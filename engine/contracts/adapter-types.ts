import type { JsonValue } from "../types.js";
import type { PoolKind } from "../pool-kind.js";

/** Data API fee/volume window labels (rolling windows over the last N). */
export type DiscoveredWindow = "30m" | "1h" | "2h" | "4h" | "12h" | "24h";

export interface DiscoveredPool {
  readonly address: string;
  readonly tvlUsd: number;
  /** Fixed-point micro-USD quantization of `tvlUsd` (F8, `engine/fixed-usd.ts`),
   *  quantized once at discovery ingestion; absent rows quantize on read. */
  readonly tvlUsdMicro?: number | undefined;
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
  /** Rolling-window gross fee USD curves (`fees` map), same labels. Optional;
   *  absent when the payload carries no windows. Feeds the pool-score LP-fee
   *  protocol subtraction without an extra fetch. */
  readonly feeWindowsUsd?: Readonly<Partial<Record<DiscoveredWindow, number>>>;
  /** Rolling-window protocol-fee USD curves (`protocol_fees` map), same
   *  labels. Optional; LP fees = gross fees - protocol fees per window. */
  readonly protocolFeeWindowsUsd?: Readonly<Partial<Record<DiscoveredWindow, number>>>;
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
  /** Per-leg chart metadata carried when an already-fetched price/chart source
   *  supplies it (fractions: 0.12 = +12%, 0.35 = 35% below the 24h high).
   *  Optional and fail-open: absent/non-finite values are unknown, never
   *  fabricated. The market gate's dead-cat-bounce / macro-downtrend guard
   *  reads them; `tokenXHigh24hUsd`/`tokenYHigh24hUsd` derive drawdown from the
   *  current leg price when no explicit drawdown is present. */
  readonly tokenXPriceChange1hPct?: number;
  readonly tokenXPriceChange24hPct?: number;
  readonly tokenXDrawdownFrom24hHighPct?: number;
  readonly tokenXHigh24hUsd?: number;
  readonly tokenYPriceChange1hPct?: number;
  readonly tokenYPriceChange24hPct?: number;
  readonly tokenYDrawdownFrom24hHighPct?: number;
  readonly tokenYHigh24hUsd?: number;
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
  /**
   * Read-only measurement quote (default false = execution-grade validation).
   *
   * `quoteSwap` normally rejects any Jupiter quote whose price impact exceeds
   * `HARD_MAX_SWAP_PRICE_IMPACT_BPS`, which is exactly the quote a diagnostic
   * probe (e.g. the AX-X exit-impact gate) needs to MEASURE. Setting this flag
   * skips only the impact cap; every other quote check (mints, amounts,
   * slippage, route, finite non-negative impact) still applies. The quote can
   * never be executed: `prepareSwap`/`submitSwap` always re-enforce the hard
   * cap, so a measurement quote above it fails before a transaction is built.
   */
  readonly forMeasurementOnly?: boolean;
  /**
   * Opt-in single-hop routing (default false = Jupiter's normal routing).
   *
   * When true the quote request asks Jupiter for direct routes only, so the
   * entry prep swap pays one pool fee instead of N hops of fee + price
   * impact. Additive and caller-opt-in: no default request changes.
   */
  readonly onlyDirectRoutes?: boolean;
  /**
   * Bounded post-close exit/orphan settlement unwind ceiling in basis points.
   *
   * Set ONLY by the autonomous settlement execution path after the standard
   * `HARD_MAX_SWAP_PRICE_IMPACT_BPS` (100 bps) full + dyadic (1/2, 1/4, 1/8)
   * chunk attempts all fail with `price_impact_exceeded`. The adapter honors
   * it ONLY on a non-measurement `Token -> SOL` request; entries
   * (`SOL -> Token`), SOL wraps, rebalances, fee conversions and every other
   * swap stay at the 100 bps hard cap even if a caller passes the field. The
   * adapter clamps it to
   * `[configuredImpactCap, HARD_MAX_EXIT_SETTLEMENT_PRICE_IMPACT_BPS (500)]`
   * (non-finite/negative ignored) and re-enforces that bounded cap across
   * quote, prepare, simulate and submit.
   */
  readonly exitSettlementMaxImpactBps?: number | undefined;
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
  /** Quote-declared intermediate mints for a multi-hop route: every
   *  `routePlan` hop mint plus Jupiter's `additionalIntermediateTokens`,
   *  minus the swap's input/output mints. The transaction verifier permits
   *  wallet-owned ATA setup for exactly these mints; an unquoted mint still
   *  fails closed. */
  readonly routeIntermediateMints?: ReadonlyArray<string>;
  /** Per-route-intermediate-mint atomic spend ceiling derived from the
   *  quote's `routePlan` step input amounts. Used to bound simulated inner
   *  transfers of an intermediate mint out of the wallet's temporary ATA. */
  readonly routeIntermediateSpendAtomic?: ReadonlyMap<string, bigint>;
  readonly rawQuote: JsonValue;
}

export interface PreparedSwap {
  readonly quote: SwapQuote;
  readonly transactionBase64: string;
  readonly transactionFormat: "legacy" | "versioned";
  readonly preparedAt: number;
  /** Jupiter-reported blockhash expiry (used to fail fast on expired swaps). */
  readonly lastValidBlockHeight?: number;
  /**
   * Transaction signature of the signed prepared transaction (derived from
   * the signed message, not from a send response). Persisted with the
   * prepared state so a crash at broadcast can be resolved on-chain.
   */
  readonly preparedSignature?: string;
}

export interface AtaRentReclaimOptions {
  readonly dryRun?: boolean;
  readonly includeWsol?: boolean;
  readonly batchSize?: number;
  /**
   * Explicit per-call opt-in for the guarded sub-dust burn+close pass.
   * Absent = follow `ATA_RENT_RECLAIM_DUST_BURN_ENABLED` (default false).
   */
  readonly dustBurn?: boolean;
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
  /** Whether the guarded sub-dust burn pass ran this call. */
  readonly dustBurnEnabled: boolean;
  /** Dust accounts that passed the fresh re-read + full verdict (cap applied on sends). */
  readonly dustBurnCandidates: number;
  /** Burned + closed dust accounts (empty on dry-run or when nothing qualified). */
  readonly burnedAccounts: ReadonlyArray<{
    readonly address: string;
    readonly mint: string;
    readonly programId: "token" | "token-2022";
    readonly amountAtomic: string;
    readonly valueUsd: number;
    readonly valueSol: number;
    readonly lamports: number;
  }>;
  readonly burnedLamports: number;
  /**
   * Submitted burn+close transactions whose confirmation was unresolved: the
   * transaction may have landed. Never counted as burned/reclaimed; retained
   * with their signature for reconciliation.
   */
  readonly unresolvedBurns: ReadonlyArray<{
    readonly address: string;
    readonly mint: string;
    readonly programId: "token" | "token-2022";
    readonly amountAtomic: string;
    readonly valueUsd: number;
    readonly valueSol: number;
    readonly signature: string;
    readonly lamports: number;
  }>;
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
  /**
   * Wallet value breakdown from the SAME cached observation (F6
   * instrumentation): native SOL + wrapped SOL, USDC, and every other SPL
   * token. Null when the snapshot could not measure the split. Purely
   * diagnostic — risk/sizing read `walletBalanceUsd` only.
   */
  readonly walletSolUsd?: number | null;
  readonly walletUsdcUsd?: number | null;
  readonly walletTokenUsd?: number | null;
}

/** One token-metadata hint derived from a Data API pool row. */
export interface TokenMetadataHint {
  readonly mint: string;
  readonly symbol: string;
  readonly decimals: number;
}
