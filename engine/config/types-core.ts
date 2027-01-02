import type { RebalanceDirection } from "../rebalance-policy.js";
import type { AutonomousTokenMode } from "../types.js";
import type { CapitalTier } from "./parse.js";

/** Core runtime, RPC, risk, paper, and universe-scan configuration fields. */
export interface AppConfigCore {
  readonly walletPrivateKey: string;
  readonly heliusApiKey: string;
  /** Skip the keyed Helius DAS `getAsset` metadata fallback (burned under an exhausted free-tier key). Defaults to false. */
  readonly heliusDasDisabled?: boolean;
  readonly solanaRpcUrl: string;
  readonly solanaRpcFallbackUrl: string;
  /** Dedicated private tx-submission RPC URL (env-only secret). Empty/unset
   *  routes sendRawTransaction through the read RPC pool; when set, live
   *  EXIT/ENTER/REBALANCE and settlement swaps submit here while reads stay
   *  on `solanaRpcUrl`/`solanaRpcFallbackUrl`. */
  readonly solanaSendTxRpcUrl?: string;
  /** Priority fee price in micro-lamports per compute unit for live
   *  transactions. 0 (default) adds no priority-fee instruction. Hard-capped
   *  by `maxPriorityFeeLamports`. */
  readonly priorityFeeMicroLamports?: number;
  /** Override priority fee price for exits/settlement when non-zero; falls
   *  back to `priorityFeeMicroLamports` otherwise. */
  readonly exitPriorityFeeMicroLamports?: number;
  /** Hard safety cap on total priority fee per transaction in lamports
   *  (default 100000 = 0.0001 SOL). */
  readonly maxPriorityFeeLamports?: number;
  /** Append Jito's read-only non-signer dontfront marker to exit/settlement
   *  transactions. Default false. */
  readonly jitoDontFrontEnabled?: boolean;
  /** Opt-in RWA/tokenized-equities market-hours guard (default false). */
  readonly rwaMarketHoursGuardEnabled?: boolean;
  /** Mints treated as tokenized equities by the RWA guard. */
  readonly rwaMints?: ReadonlySet<string>;
  /** Opt-in stock-lookalike screening (default false): reject pools whose leg
   *  symbol imitates a curated US equity ticker without an `rwaMints` mint. */
  readonly blockStockLookalikes?: boolean;
  /** Minutes before 16:00 ET treated as closed (default 15). */
  readonly rwaPreCloseBufferMinutes?: number;
  /** Minimum interval between Solana RPC requests (ms). Defaults to 250. */
  readonly rpcMinIntervalMs: number;
  /**
   * RPC request allowance per day for THIS profile (0/unset = off). Concurrent
   * profiles share a provider's per-IP quota, so the allowance is per arm and
   * the operator sizes each arm's share; the derived minimum spacing
   * (`rpcMinIntervalMs`) bounds both the per-minute rate and the daily volume.
   */
  readonly rpcRequestsPerDay?: number;
  /**
   * Per-endpoint daily allowances, index-aligned with the read pool
   * (RPC_ENDPOINT_BUDGETS): a positive entry states that provider's own
   * published limit, and the entries that are absent, blank or `0` split what
   * the stated limits LEFT of `rpcRequestsPerDay`, equally. Stated limits that
   * already consume the profile total leave those legs a ZERO share, which makes
   * them unselectable (zero is a cap, not "unlimited"); the whole list is scaled
   * down when it sums past the profile. Empty = an even split.
   */
  readonly rpcEndpointBudgets?: readonly number[];
  /**
   * Share of the daily RPC allowance (`RPC_REQUESTS_PER_DAY`) kept for
   * held-position reads: once the remaining share of the read pool's allowance
   * drops to this percentage, NEW-pool evaluations stop for the cycle and the
   * rest of the allowance is left for held pools. 0 (default) = off.
   */
  readonly rpcHeldReservePct?: number;
  /**
   * RPC pool selection strategy: "sticky" (default) keeps healthy traffic on
   * primary legs; "spread" load-balances across all healthy configured
   * primary+fallback legs (recommended for keyless free-provider pools).
   */
  readonly rpcPoolStrategy?: "sticky" | "spread";
  /** DLMM client cache TTL per pool (ms). Defaults to 300000 (5 min). */
  readonly dlmmCacheTtlMs?: number;
  readonly paperTrading: boolean;
  /**
   * Opt-in paper-only ENTRY veto from the pool's realized fee-vs-IL history
   * (`PAPER_ENTRY_FEE_IL_MEMORY_ENABLED`, default false): skip the paper ENTER
   * when a prior close on this pool claimed fees and still lost more to the
   * non-fee leg than those fees returned. Strictly paper-only.
   */
  readonly paperEntryFeeIlMemoryEnabled?: boolean;
  /**
   * Opt-in paper-only ENTRY veto from the pool's aggregate realized fee-vs-IL
   * coverage (`PAPER_ENTRY_FEE_IL_COVERAGE_ENABLED`, default false): skip the
   * paper ENTER when the pool's prior decomposed closes together captured less
   * in fees than the non-fee leg lost. Strictly paper-only.
   */
  readonly paperEntryFeeIlCoverageEnabled?: boolean;
  /** Count HTTP/RPC wire bytes in cycle logs. Default true; `0` disables. */
  readonly wireMeterEnabled?: boolean;
  /**
   * Opt-in SIGHUP hot reload (default false). When enabled, a SIGHUP queues a
   * reload for the next scan-cycle boundary; only hot-reloadable fields swap,
   * and any restart-only change rejects the whole reload (last-known-good).
   */
  readonly configHotReloadEnabled?: boolean;
  /**
   * Capital-tier sizing preset (default "manual" = existing behavior). Opt-in
   * `micro`/`standard`/`large` (or `auto`, derived from the paper portfolio)
   * fills conservative sizing defaults for keys the operator did not set.
   */
  readonly capitalTier?: CapitalTier;
  readonly autonomousTokenMode: AutonomousTokenMode;
  readonly candidateMinHealthyScans: number;
  readonly candidateMinObservationMs: number;
  readonly candidateScanLimit: number;
  readonly candidateMinPoolAgeMs: number;
  readonly maxMarketDataAgeMs: number;
  readonly maxSwapSlippageBps: number;
  readonly maxSwapPriceImpactBps: number;
  /** Settlement sale-impact guard cap (% of the token leg's spot value a
   *  quoted sale may short before chunking). Default 5 (0..100); 100
   *  effectively disables the guard. */
  readonly settlementMaxImpactPct: number;
  /**
   * Bounded post-close exit/orphan settlement unwind ceiling in bps, clamped
   * 100..500 (default 100 = off). Only used as a fallback after the standard
   * 100 bps full + dyadic (1/2, 1/4, 1/8) settlement quotes all fail with
   * `price_impact_exceeded`; entries, rebalances and fee conversions stay at
   * the 100 bps hard swap cap.
   */
  readonly exitSettlementMaxImpactBps: number;
  readonly settlementDustUsd: number;
  readonly settlementMaxPendingMs: number;
  readonly maxDailyDrawdownPct: number;
  /**
   * SOL-denominated daily-drawdown telemetry: seed/persist the SOL day
   * baseline and compute SOL drawdown (observability only, never blocks).
   * Default true in loadConfig; absent in standalone fixtures = off.
   */
  readonly solDailyDrawdownTelemetryEnabled?: boolean;
  /**
   * SOL daily-drawdown gate enforcement (default false). When on, a known
   * SOL drawdown at/above `maxSolDailyDrawdownPct` arms the same
   * `daily_drawdown` pause as the USD gate (additive union).
   */
  readonly solDailyDrawdownEnabled?: boolean;
  /** SOL daily-drawdown threshold percent (0 = gate off). */
  readonly maxSolDailyDrawdownPct?: number;
  readonly maxConsecutiveExecutionFailures: number;
  readonly agentInstanceId: string;
  readonly scanIntervalMs: number;
  /**
   * Fast held-position risk watchdog poll cadence (ms). Default 30_000; 0
   * disables. Active values clamp to 10_000..300_000 and only slice the
   * inter-cycle wait when shorter than `scanIntervalMs`.
   */
  readonly positionRiskPollMs?: number;
  /** Repeated-tremor bounce-exit minimum tremor crossings (0 disables; default 2). */
  readonly tremorExitMinDrops?: number;
  /** Tremor drop floor as a fraction (default 0.05 = −5.0%). */
  readonly tremorExitDropPct?: number;
  /** Armed bounce-exit recovery ceiling as a fraction (default 0.025 = −2.5%). */
  readonly tremorExitBouncePct?: number;
  /**
   * Normal-lane maker-unwind master switch (default OFF). When on, a
   * non-launch normal-lane position that filled out-of-range BELOW its band
   * (100% Token X) is relisted as a single-sided Ask BidAsk band above the
   * active bin instead of being closed through a taker swap; the policy's
   * own timeout/loss-floor/downtrend stops still force a taker exit.
   */
  readonly makerUnwindEnabled?: boolean;
  /** Maker-unwind Ask band width in bins (default 6, clamped 2–70). */
  readonly makerUnwindWidthBins?: number;
  /** Hard maker-unwind window ceiling in ms (default 1_800_000 = 30 min). */
  readonly makerUnwindTimeoutMs?: number;
  /** Maker-unwind loss floor as a fraction of cost basis (default 0.05 = −5%). */
  readonly makerUnwindMaxLossPct?: number;
  /** Per-cycle wall-clock budget (ms) for NEW-pool evaluations; held pools
   * always scan. 0/unset = disabled (unbounded candidate tail, pre-AX-X
   * behaviour). Optional so standalone fixtures that omit it keep compiling. */
  readonly scanCycleBudgetMs?: number;
  readonly minPoolTvlUsd: number;
  readonly minFeeIlRatio: number;
  /**
   * Fee-vs-realised-volatility ENTER screen (measurement-first, DEFAULT OFF —
   * today's behaviour). When on, a normal-lane ENTER is rejected unless the
   * MEASURED (datapi) fee yield over `feeVolatilityHoldMs` clears the expected
   * IL of a one-sigma adverse move scaled from the pool's observed per-cycle
   * active-bin volatility (`engine/fee-volatility.ts`). Unknown inputs (short
   * bin history, unmeasurable σ) fail open.
   */
  readonly feeVolatilityGateEnabled?: boolean;
  /** Reject floor for that ratio. Default 1.0 is the mathematical BREAK-EVEN
   *  line, not a calibrated threshold. */
  readonly feeVolatilityMinRatio?: number;
  /** Expected hold the fee and IL expectations are priced over. Default
   *  3 600 000 (1 h) — the ledger's median hold is 93.5 min. */
  readonly feeVolatilityHoldMs?: number;
  readonly tvlDropExitPct: number;
  readonly volumeAuthThreshold: number;
  /**
   * ENTER-side volume-authenticity floor, clamped up to `volumeAuthThreshold`
   * at load: the pre-filter/EXIT bar stays the looser gate and the candidate
   * bar derives from it.
   */
  readonly entryVolumeAuthMin: number;
  /** Rebalance dwell. AX-DERIVE: an absolute FLOOR — the dwell is derived per
   *  position from the exit-maturity break-even identity (fees EARNED covering
   *  one modeled round trip), and only for a position that is IN range: the
   *  identity prices fees an out-of-range position is not earning, so OOR
   *  rebalances keep this static value alongside the OOR grace. Volatility EXITs
   *  keep it too, so a derived maturity cannot postpone capital protection. */
  readonly minRebalanceIntervalMs: number;
  /** Hard floor (ms) under the OOR-grace interval bypass: grace expiry may
   *  override `minRebalanceIntervalMs` but never this floor, so a trending
   *  pool cannot rebalance every few minutes. Default 1h; 0 disables. */
  readonly rebalanceGraceFloorMs?: number;
  readonly minRebalanceNetBenefitUsd: number;
  /**
   * Optional percentage-scaled rebalance benefit threshold (fraction, default
   * 0 = off): when > 0 the effective threshold is
   * `min(minRebalanceNetBenefitUsd, max(0.5, ticketUsd × pct))`, so small
   * tickets do not need a $10 net benefit to justify a rebalance.
   */
  readonly minRebalanceNetBenefitPct?: number | undefined;
  /** Crystallization debit factor (0..2, default 1): the Phase-2 rebalance
   *  simulation net benefit is debited by this factor × the IL-vs-HODL gap a
   *  range move would lock in. 0 restores the legacy fee-vs-gas-only gate. */
  readonly rebalanceCrystallizationFactor?: number;
  /** Directional rebalance policy for the generic Phase-2 path: "both"
   *  (default, symmetric recentering), "up" (never chase a falling price
   *  down), or "down". Runner/launch lanes keep their own repositioning. */
  readonly rebalanceDirection?: RebalanceDirection;
  /** Reshape-Liquidity trigger in bins (0 = off, default): when the active
   *  bin has drifted this far from the reshape anchor while in range, the
   *  position is reshaped inside its existing bounds (shape preserved). */
  readonly redistributionTriggerBins?: number;
  /** Minimum interval between reshapes (ms). Default 1h. */
  readonly redistributionMinIntervalMs?: number;
  /** Edge flip buffer in bins (0 = off, default): within this many bins of a
   *  range edge a reshape flips the distribution to bidask (swing shape). */
  readonly redistributionFlipBufferBins?: number;
  readonly confidenceThreshold: number;
  readonly paperPortfolioUsd: number;
  /** Paper-only exit settlement shortfall base bps for non-major legs (default 50; 0 = idealized). */
  readonly paperExitShortfallBps?: number | undefined;
  /** Paper-only refundable position/bin-array/ATA rent lock in lamports (default 45_000_000; 0 = off). */
  readonly paperRentLockLamports?: number | undefined;
  /** Paper-only per-transaction priority fee in USD (default 0.001). */
  readonly paperPriorityFeeUsd?: number | undefined;
  /** Paper-only: use the cycle's live SOL price for rent-lock/close valuation (default true). */
  readonly paperUseLiveSolPrice?: boolean | undefined;
  readonly minBinUtilization: number;
  readonly maxRebalanceRangeBins: number;
  /**
   * Lifetime per-position rebalance cap (`MAX_REBALANCES_PER_POSITION`,
   * default `0` = off, bounded 0-1000). Lifetime rebalances are the recorded
   * `position_events` rows with `event = 'REBALANCE'` (no schema change); a
   * position whose count reached the armed cap is held instead of reshaped,
   * with an audited `[max-rebalances]` REBALANCE rejection. Only REBALANCE can
   * ever be blocked — EXIT (and fee claims) stay sovereign.
   */
  readonly maxRebalancesPerPosition?: number | undefined;
  readonly watchlistPools: ReadonlyArray<string>;
  // New features
  readonly stopLossPct: number;
  readonly trailingStopPct: number;
  /** Wall-clock trailing-stop confirmation window (ms). */
  readonly trailingStopConfirmMs?: number | undefined;
  /**
   * Consecutive cycles the trailing-stop drawdown must persist before EXIT
   * (anti-phantom): derived from `trailingStopConfirmMs / SCAN_INTERVAL_MS`
   * (max(2, ceil)).
   */
  readonly trailingStopConfirmCycles: number;
  /** Wall-clock OOR grace window (ms). */
  readonly oorGracePeriodMs?: number | undefined;
  /** Effective OOR grace cycles (derived from ms/cadence unless legacy override). */
  readonly oorGracePeriodCycles: number;
  /** Claim cadence. AX-DERIVE: no longer the cadence — the claim interval is
   *  derived per position from its measured accrual rate reaching the
   *  harvest-gate floor. This value is the ceiling on that wait (never wait
   *  longer than the operator allowed) and the fallback when the rate is not
   *  measurable yet. */
  readonly feeClaimIntervalMs: number;
  readonly enablePoolDiscovery: boolean;
  readonly discoveryMinTvlUsd: number;
  readonly discoveryMinFeeRatio: number;

  // ─── Market-scan mode (universe-driven trading) ─────────────────────────
  // When enabled, the watchlist is OPTIONAL: the engine continuously scans
  // the top pages of the Meteora universe (by TVL), re-runs the market gate
  // (TVL / fee APR / volume / token-safety / bin-step) on a refresh cadence,
  // and trades the top-ranked pools through the normal per-pool gates —
  // safety screening, metrics, pre-filter, ENTER/HOLD/EXIT, risk. Pools that
  // stop qualifying fall out of the active set; open positions are always
  // kept in the scan set so exits never stall. Optional (like the Wave-17
  // fields) so standalone fixtures that omit them keep compiling; loadConfig
  // always sets all of them.
  readonly marketScanEnabled?: boolean;
  /** How often the universe gate re-runs and the ranked set is rebuilt.
   *  Default 30 min; minimum 60 s. */
  readonly marketScanRefreshIntervalMs?: number;
  /** Top-N pages of the TVL-ranked universe fetched per refresh.
   *  Default 3 (covers every pool above ~$50-100K TVL). */
  readonly marketScanUniversePages?: number;
  /** Rows per universe page (BR1 wire reduction). 0/unset = derived from the
   *  active-set size: clamp(activeCount × 3, 150, 1000). A positive value is
   *  an integer override in [1, 1000]. With 3 pages on both sort axes, the
   *  default topK 30 fetches 3 × 2 × 150 = 900 records/refresh; the old
   *  fixed 1000 fetched 6,000 (≈456 MB/day decompressed). */
  readonly marketScanUniversePageSize?: number;
  /** Universe sort for the market scan: `tvl` (TVL desc, default, large pools
   *  first) or `fee` (24h fee/TVL ratio desc — surfaces the hot yield pools
   *  in the first pages, aligning the fetch with the market gate's fee-APR
   *  ranking and reducing the pages needed to reach the runnable set). */
  readonly marketScanUniverseSort?: "tvl" | "fee";
  /** Creation-axis universe fetch (AX-X): also fetch the newest-first page
   *  (`pool_created_at:desc`) each refresh so <1h-old pools enter the fetched
   *  universe. Default true; false restores tvl/fee axes only. */
  readonly marketScanUniverseCreatedAxis?: boolean;
  /** Minimum TVL for a pool to pass the market gate. Default $50K. */
  readonly marketScanMinTvlUsd: number;
  /** Maximum TVL for market-gate admission; 0 (default) disables. Deep pools
   *  dilute fee share at small sizes — see MarketGateConfig.maxTvlUsd. */
  readonly marketScanMaxTvlUsd?: number;
  /** Volume-turnover admission band (volume24h / tvl): below min = dead pool,
   *  above max = wash. Defaults 0.02 / 50 (were hardcoded in program.ts). */
  readonly marketScanMinTurnover: number;
  readonly marketScanMaxTurnover: number;
  /** Minimum annualized fee/TVL percent for the market gate (fees24h × 365 /
   *  tvl × 100). Default 100 (only real-yield pools enter the active set). */
  readonly marketScanMinFeeApr: number;
  /**
   * Extra market-gate fee-APR floor for major pairs (SOL/stable ↔ SOL/stable).
   * Default 200. 0 disables. Flat majors historically dominated churn PnL.
   */
  readonly marketScanMajorMinFeeApr: number;
  readonly marketScanRunnerEnabled?: boolean;
  /**
   * Opt-in hot-runner preset: the market gate additionally requires a live
   * 30m fee/TVL window, a coarse bin step, plausible fee-to-volume and real
   * turnover. Off by default — enabling it changes which pools are selected.
   */
  readonly runnerPresetEnabled?: boolean;
  readonly marketScanRunnerMinFeeApr?: number;
  /** Minimum net active-bin drift (bins) for runner admission. A runner whose
   *  drift sits below this floor is a sustained decliner, not a dip — reject
   *  BEFORE the drift-gate exemption can buy it. Default -8 (matches the
   *  normal-lane drift floor). */
  readonly marketScanRunnerMinDriftBins?: number;
  readonly marketScanRotationEnabled?: boolean;
  readonly marketScanRotationAprMult?: number;
  /** Normal-lane challenger rotation: when the portfolio is full, rotate the
   *  worst measured normal position into a materially better normal candidate. */
  readonly normalLaneRotationEnabled?: boolean;
  readonly normalLaneRotationAprMult?: number;
  /** Wall-clock runner APR confirmation window (ms). */
  readonly marketScanRunnerConfirmMs?: number | undefined;
  /** Effective runner confirmation cycles (derived from ms/cadence unless legacy override). */
  readonly marketScanRunnerConfirmCycles?: number;
  readonly marketScanRotationArmMs?: number;
  /** Regime-gate master switch: herding ENTER damper. Default false. */
  readonly regimeHerdingGateEnabled?: boolean;
  /** Herding block threshold on cross-pool edge density (default 0.8). */
  readonly regimeHerdingEdgeThreshold?: number;
  /** Herding block threshold on mean pairwise correlation (default 0.6). */
  readonly regimeHerdingCorrThreshold?: number;
  /** Euphoria damper for the runner lane (self-relative APR outlier). Default false. */
  readonly runnerAprOutlierEnabled?: boolean;
  /** Self-rank at/above which a runner APR is a spike outlier (default 0.98). */
  readonly runnerAprOutlierPercentile?: number;
  /** Market-stage ENTER posture policy (Issue #574 Slice 3). Default false. */
  readonly marketStagePolicyEnabled?: boolean;
  /** Paper-first market-stage posture A/B (crash enter-halt, thin tighten,
   *  growth full + win-churn eligible, EXIT sovereign). Default false. */
  readonly marketStagePostureEnabled?: boolean;
  /** Opt-in paper-only early-token 8-gate discovery filter on launch/runner
   *  ENTERs (`engine/early-token-gates.ts`; fail-closed on unknown inputs;
   *  EXIT/REBALANCE/cooldowns untouched). Default false. */
  readonly earlyToken8GateEnabled?: boolean;
  /** Opt-in wave-riding exit state machine (ratcheting profit floor + fee/volume
   *  exhaustion + max hold; hard loss cap and emergency exits stay sovereign). */
  readonly waveRidingExitEnabled?: boolean;
  /** Thin-stage multiplier on the market entry fee-APR floor (default 2, clamped 1–10). */
  readonly marketStageThinFeeFloorMult?: number;
  /** Thin-stage ENTER size multiplier (default 0.5, clamped 0.05–1). */
  readonly marketStageThinSizeMult?: number;
  /** Arms the volume-burst trigger inside the hot-window lane. Default false. */
  readonly flashVolumeTriggerEnabled?: boolean;
  /** Volume burst multiple vs trailing median required (default 2.5). */
  readonly flashMinSpikeRatio?: number;
  /** Trailing per-cycle readings forming the spike baseline (default 8). */
  readonly flashBaselineWindow?: number;
  /** Minimum current 24h volume (USD) for a burst entry (default 10000). */
  readonly flashMinVolumeUsd?: number;
  /** Churn circuit breaker: max ENTERs per pool per UTC day. Default 4.
   *  0 disables the cap. Exits are never restricted. */
  readonly churnMaxEntriesPerPoolPerDay: number;
  /** Opt-in win-aware daily churn ceiling: when the pool's most recent closed
   *  position has measured realizedPnlUsd > 0, allow up to this many ENTERs
   *  per pool per UTC day instead of the strict base cap. Losing, scratch,
   *  unpriced and never-closed pools stay at the base cap. Default 0 = off. */
  readonly churnWinMaxEntriesPerPoolPerDay?: number;
  /** Hold-bias master switch: suppress the fee-trend economic EXITs
   *  (fee/IL < 0.5, volume-authenticity, yield-regression, fee-decay) while a
   *  position stays in-range and not materially underwater, so liquidity keeps
   *  collecting fees instead of churning round-trips at spread cost.
   *  Capital-protection exits (W15, IL dominance, dust, TVL drop, trailing
   *  stop, lifecycles) are NEVER suppressed. Default false. */
  readonly holdBiasEnabled?: boolean;
  /** Normal-lane fast 1h-fee decay EXIT (issue #575). Default false. */
  readonly feeDecayExitEnabled?: boolean;
  /** Exit when measured 1h fees fall below this fraction of the per-position
   *  observed peak (0.25 = 25%). Default 0.25. */
  readonly feeDecayExitPct?: number;
  /** Minimum position age before the fee-decay exit may fire (default 15m;
   *  0 disables the floor). */
  readonly feeDecayExitMinAgeMs?: number;
  /** Laddering: split an ENTER into tight+wide positions for fee vs buffer. OFF by default. */
  readonly ladderEnabled?: boolean;
  /** Tight leg multiplier on the resolved half-width (e.g. 0.6). */
  readonly ladderTightMult?: number;
  /** Wide leg multiplier on the resolved half-width (e.g. 1.6). */
  readonly ladderWideMult?: number;
  /** Market-gate absolute 24h fee floor (USD). Focuses the scan universe on
   *  pools with real fee dollars — percentage APR alone admits micro-pools
   *  with spectacular ratios but trivial income. Default 0 = disabled. */
  readonly marketScanMinFees24hUsd?: number;
  /** Market-gate absolute 24h volume floor (USD). Real sustained volume is
   *  the honeypot counter-signal. Default 0 = disabled. */
  readonly marketScanMinVolume24hUsd?: number;
  readonly yieldRegressionExitPct?: number;
  readonly feeCaptureConversionCostPct: number;
  readonly feeCaptureHarvestCostUsd: number;
  /** Per-swap cost (slippage + fees) the runner churn model charges each OOR
   *  exit's round trip, as a fraction (0.005 = 0.5%). Default 0.005. */
  readonly runnerSwapCostPct: number;
  /** Minimum net daily yield (% of the position) a runner must clear AFTER
   *  churn/IL/swap costs to enter or keep running; below this the runner
   *  bleeds and is skipped / exited. Default 1 (%/day). */
  readonly runnerNetFloorPct?: number;
  readonly harvestMinNetUsd: number;
  readonly harvestMaxCostPct: number;
  readonly harvestTxCostUsdEst: number;
  readonly allowTransferFeeTokens?: boolean;
  /** How long (ms) a failed live EXIT blocks re-entry into its non-base legs.
   *  Parser-populated default 1h (min 60s). Required — parser always sets it. */
  readonly tokenFailureBlockMs: number;
  /** Rug exit = a closed position whose realized PnL ≤ -(depositedUsd × this).
   *  Default 0.5: a 50%+ realized loss marks a rug/drain and arms the rug-token
   *  block for the position's non-stable legs. Clamped [0.05, 1]. */
  readonly rugExitLossPct: number;
  /** How long (ms) a rug exit blocks re-entry into the rugged token. Default
   *  7 days; clamped [1h, 30 days]. Distinct from tokenFailureBlockMs so a
   *  drained token stays blocked far longer than a transient exit failure. */
  readonly rugTokenBlockMs: number;
  /** Auto-learning dev-blocklist master switch (default false). When enabled,
   *  a confirmed rug (the same catastrophic-loss predicate that arms
   *  `token_rug_block`) quarantines the rugged token's on-chain mint authority
   *  — the deployer fallback the deployer blacklist already documents — for
   *  `devBlocklistTtlMs`. ENTER-only: never gates an EXIT. */
  readonly devBlocklistAutoLearnEnabled?: boolean;
  /** TTL (ms) for an auto-learned deployer quarantine. Default 7 days
   *  (168h), clamped [1h, 720h]. A re-learn never shortens a longer existing
   *  quarantine. */
  readonly devBlocklistTtlMs?: number;
  /** Operator allowlist of deployer addresses exempt from the auto-learned
   *  quarantine (manual override). Checked before every block; an exempt
   *  deployer can never be quarantined. */
  readonly devBlocklistAllowlist?: ReadonlySet<string>;
  readonly minYieldExitAgeMs?: number;
  /**
   * Hard backstop: EXIT once a position has been open this long, regardless
   * of measured-fee status. 0 disables. Every measured/unmeasured economic
   * exit (fee/IL, yield-regression) skips when fee data is unmeasured
   * (heuristic/gecko sources) — this is the only gate that still fires then,
   * closing the gap that let three positions on one pool ride 12-13 days of
   * slow bleed with no measured signal ever triggering. Cross-wallet field
   * research (7 independent high-winrate Meteora LP wallets) unanimously
   * flags <1 day holding as its own strongest band and 7-30d/30d+ as its
   * weakest — default is deliberately looser than that sweet spot (this is a
   * backstop against multi-day drift, not the primary hold-time discipline)
   * so it never cuts a legitimate multi-day winner short. Launch-mode
   * positions are exempt (own timebox lifecycle already bounds their age).
   */
  readonly maxPositionAgeMs: number;
  /**
   * Fee-starvation exit age: EXIT when a position is older than this AND has
   * earned less than feeStarvationMinFeesUsd in combined swap fees + rewards.
   * Default 72h: ledger-verified (zero closes exceed 53h, so no backtest churn;
   * only survivors and future stuck capital). Clamped [1h, 30 days]; 0 disables.
   */
  readonly feeStarvationAgeMs: number;
  /** Fee floor below which an old position counts as starved. Default $1. */
  readonly feeStarvationMinFeesUsd?: number;
  /**
   * Left-tail hard stop: EXIT when mark PnL ≤ -(deposited × this). Default 0.35.
   * 0 disables. Age-free capital protection (independent of trailing stop).
   */
  readonly maxPositionLossPct?: number;
  /**
   * Opt-in loss cap for positions entered SINGLE-SIDED (e.g. a wide
   * single-sided SOL bid): EXIT when mark PnL ≤ -(deposited × this). Default 0
   * = inherit `maxPositionLossPct` (zero behavior change). Only reached when
   * > 0; a two-sided entry always keeps `maxPositionLossPct`. Classification
   * reads entry state only (entry leg USD values, else the entry/rebalance
   * anchor vs the funded range), never the live drifting active bin.
   */
  readonly singleSidedMaxPositionLossPct?: number;
  /**
   * Opt-in OOR-above single-sided-Y profit lock
   * (`SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED`, default false = byte-identical).
   * A single-sided Y (quote/SOL) bid strictly above its upper bin holds 100%
   * quote + earned fees; after `max(OOR_GRACE_PERIOD_MS, 300000)` ms out of
   * range it EXITs with `[oor-above-profit-lock]` instead of chasing the top
   * upward. Two-sided and OOR-below positions are never affected, and the
   * switch also withholds upward rebalances on the same shape.
   */
  readonly singleSidedOorAboveExitEnabled?: boolean;
  /**
   * Opt-in fee-included net-PnL floor for the discretionary
   * `[oor-above-profit-lock]` exit (`SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD`,
   * default 0 = off, bounded 0..1000). When > 0 the profit lock is suppressed
   * until `currentValueUsd + claimed fees + claimed rewards + unclaimed fees
   * (counted at most once) - depositedUsd - entryOverheadUsd` clears this USD
   * floor. Unknown valuation/overhead fails SAFE (allows the exit); sovereign
   * exits are never gated by it. Strictly paper-only (live enforces 0).
   */
  readonly singleSidedOorAboveMinNetUsd?: number;
  /**
   * Consecutive fast-watchdog observations a loss-cap breach must persist
   * before the `[position-loss-cap]` EXIT fires
   * (`POSITION_LOSS_CAP_CONFIRM_POLLS`, default 1 = immediate, the shipped
   * behavior). `>= 2` confirms the breach across that many FRESH observations
   * — each counted at least 61 s after the previous one, past the adapter's
   * 60 s `getPositionValueUsd` mark cache, so a cached repeat cannot
   * double-count; `2` therefore means two fresh observations >= 61 s apart,
   * NOT two 30 s polls. A healthy poll resets the streak, and a drawdown at or
   * over 1.5× the effective cap still exits on the first poll (rug bypass).
   * Integer, clamped 1–10.
   */
  readonly positionLossCapConfirmPolls?: number;
  /**
   * Opt-in asymmetric payoff floor for the normal-lane `[expected-profit]`
   * ENTER gate (`EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO`, default 0 = off):
   * the modeled expected net must cover `ratio × positionSizeUsd ×
   * effectiveLossCapPct` (the dollars the stop can lose), where the effective
   * cap is the single-sided cap for single-sided entries when it is > 0.
   * Inert at 0 or with a zero/disabled loss cap. Clamped 0–5.
   */
  readonly expectedProfitMinRiskRewardRatio?: number;
  /**
   * LP Upgrade 3 risk-budget ceiling (`RISK_BUDGET_MAX_TRADE_RISK_PCT`):
   * maximum fraction of account equity one position may lose at its stop,
   * priced over `stopLossPct + roundTripCostPct` (modeled swap/tx drag).
   * Tickets are capped at `equity x riskPct / (stop + cost)` and can only
   * shrink — never above the configured `MAX_ENTRY_SIZE_USD`. 0 = off.
   */
  readonly riskBudgetMaxTradeRiskPct?: number;
  /**
   * LP Upgrade 3 fractional-Kelly sizing (`KELLY_SIZING_ENABLED`, default
   * false): scale each ticket by a conservative fraction of the closed-ledger
   * Kelly edge, gated by a 20-priced-trade minimum sample. The multiplier is
   * bounded to [0.25, 1] and never inflates a ticket.
   */
  readonly kellySizingEnabled?: boolean;
  /**
   * Kelly fraction of full Kelly (`KELLY_FRACTION_MULTIPLIER`, default 0.25,
   * clamped 0.05–0.5). Full Kelly is deliberately unreachable.
   */
  readonly kellyFractionMultiplier?: number;
  /**
   * Stale-read guard (2026-12-14): ms of consecutive failed live
   * position-value reads before the mark counts as stale — mark-projection
   * EXITs (TA-exhaustion, trailing stop, loss-cap) are suppressed, adds on
   * the pool are blocked, and HOLDs carry `[stale-read]`. Default 5 min;
   * 0 disables. Live mode only (paper marks are local). In-memory per
   * process: a restart re-anchors on its first observed failure.
   */
  readonly positionStaleReadMs?: number;
  /**
   * Stale-read hard limit: ms of consecutive failed live reads before a
   * confidence-1 EXIT is forced (the exit path re-reads fresh chain state).
   * Default 30 min; 0 disables forced exits (stale marking still applies).
   * Never precedes `positionStaleReadMs`.
   */
  readonly positionStaleExitMs?: number;
  readonly marketScanMaxNegativeDriftBins?: number;
  /**
   * NORMAL-lane falling-knife ENTER block (default true). The `[drift-gate]`
   * needs the in-memory bin ring and fails OPEN on a cold ring; this gate
   * covers that window with the DB snapshot anchor: a non-major pool whose
   * known ~24h change is a drop beyond `normalLaneFallingKnifeDropPct` is
   * rejected with `[falling-knife-gate]` even before any bin history exists.
   * False restores the pre-gate behaviour (cold-ring drift stays fail-open).
   */
  readonly normalLaneFallingKnifeBlockEnabled?: boolean;
  /** Drop floor for `[falling-knife-gate]` as a fraction (default 0.25). */
  readonly normalLaneFallingKnifeDropPct?: number;
  /** Recovery band above the drop floor required to clear an active
   *  falling-knife trip early, as a fraction (default 0.05 = 5pp). */
  readonly fallingKnifeHysteresisPct?: number;
  /** How long a tripped `[falling-knife-gate]` pool stays blocked (ms,
   *  default 1_800_000 = 30m; 0 disables the cooldown). */
  readonly fallingKnifeCooldownMs?: number;
  /**
   * Opt-in normal-lane below-spot one-sided BidAsk entry
   * (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED`, default false = byte-identical).
   * Non-major SOL-quoted pools open a 100%-SOL band wholly below the active
   * bin; a non-SOL quote is skipped with an audited `[normal-bidask]` reason,
   * never silently centered. Positions carry
   * `positionMode: "normal-bidask"` and the resting-bid lifecycle
   * (`engine/normal-bidask-lifecycle.ts`).
   */
  readonly normalEntryBelowSpotBidaskEnabled?: boolean;
  /**
   * Top-edge dip for the below-spot bid as a PRICE fraction (default 0.08,
   * clamped 0..0.30), decoupled from `TA_LIMIT_DIP_PCT`. The band's upper
   * edge is `activeBinId - margin - dipOffsetBins`; 0 keeps the smallest
   * legal strictly-below-market edge (one empty bin + one dip bin).
   */
  readonly normalBidaskTopOffsetPct?: number;
  /**
   * Depth floor for the below-spot bid band in bins (default 60, integer
   * 10..69). The band preserves `2 × entry half-width + 1` minus dip but
   * never shrinks below this floor — the live <60-bin cohort was a losing
   * shape (41% WR / -$16.41) — and never exceeds one Meteora position
   * (`maxBins - 1` ≤ 69).
   */
  readonly normalBidaskMinBandBins?: number;
  /**
   * Unfilled-bid timebox in hours (`NORMAL_BIDASK_MAX_HOLD_HOURS`, default 0
   * = disabled, 0..168): an UNFILLED normal-bidask bid above its band
   * EXITs with `[normal-bidask-timebox]` so a resting bid cannot starve
   * `MAX_OPEN_POSITIONS` forever. A bid with fill evidence is never timeboxed
   * by this key; `NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS` owns the filled case.
   */
  readonly normalBidaskMaxHoldHours?: number;
  /**
   * Filled-position time stop in hours (`NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS`,
   * default 0 = disabled, 0..168): a FILLED normal-bidask bid that is still
   * strictly BELOW its entry band (100% token X, the unrecovered state) after
   * this age EXITs with `[normal-bidask-filled-timebox]`. A bid that recovered
   * into or above its band is never timeboxed (it is not the unrecovered
   * bag-holder this stop owns), and an unfilled bid stays with
   * `NORMAL_BIDASK_MAX_HOLD_HOURS`. `0` is completely inert.
   */
  readonly normalBidaskFilledMaxHoldHours?: number;
  /**
   * Unfilled-bid runaway ceiling as a PRICE percentage above the band's
   * upper edge (`NORMAL_BIDASK_RUNAWAY_PCT`, default 0 = disabled, 0..200):
   * an UNFILLED normal-bidask bid left behind by a rally EXITs with
   * `[normal-bidask-runaway]` instead of chasing the top. Filled bids are
   * never runaway-exited (the `[oor-above-profit-lock]` owns them).
   */
  readonly normalBidaskRunawayPct?: number;
  /**
   * Opt-in 1h entry-overextension guard (`ENTRY_MAX_1H_PUMP_PCT`): reject an
   * ENTER when the pool's measured ~1h price change exceeds this ceiling in
   * PERCENT points (8 = +8%), with an audited `[overextension-gate]` ENTER
   * decision. `0` (default) is completely inert, the range is 0..200, and an
   * unknown 1h change (cold/young pool) fails OPEN. ENTER-only: never blocks
   * EXIT or REBALANCE. Field basis: entries after a >+8% 1h vertical pump lost
   * -$14.18 across 21 trades, including Cheese +25.7%/+18.4%, TAPP +17.3% and
   * SOLC +14.9%.
   */
  readonly entryMax1hPumpPct?: number;
  readonly entryMomentumConfBoost?: number;
  readonly entryMomentumReferenceBins?: number;
  readonly entryMomentumScoreWeight?: number;
  readonly takeProfitEnabled?: boolean;
  readonly takeProfitPct?: number;
  /** Minimum projected net PnL (USD) required before `[tp-target]` may fire
   *  (`TAKE_PROFIT_MIN_NET_USD`, default 0.05; 0 disables the check). */
  readonly takeProfitMinNetUsd?: number;
  /** Opt-in positive-PnL-floored trailing take-profit activation (fraction
   *  above the cost basis at which the trail arms; `TRAILING_TP_ACTIVATION_PCT`,
   *  default 0 = off, bounded 0..5). Requires
   *  `0 < trailingTpDropPct < trailingTpActivationPct`. */
  readonly trailingTpActivationPct?: number;
  /** Trail distance below the peak PnL at which the floored trailing
   *  take-profit fires (`TRAILING_TP_DROP_PCT`, default 0 = off, bounded 0..2).
   *  It never fires at or below break-even (hard +0.1% floor). */
  readonly trailingTpDropPct?: number;
  /** Opt-in per-position market-cap thesis-break stop: exit when the pool's
   *  measured non-major-leg market cap drops at least this fraction below the
   *  ENTER stamp (`THESIS_BREAK_MCAP_DROP_PCT`, default 0 = off, bounded
   *  0..0.95). Fails open on unknown caps and requires two consecutive
   *  breaches. */
  readonly thesisBreakMcapDropPct?: number;
  /** Minimum hold (minutes) before the thesis-break stop may vote
   *  (`THESIS_BREAK_MIN_HOLD_MIN`, default 5, bounded 0..1440). */
  readonly thesisBreakMinHoldMin?: number;
  /** TA-exhaustion EXIT master switch (#237). Default true — preserves the
   *  pre-#237 always-on behavior; false disables the gate entirely. */
  readonly taExhaustionEnabled?: boolean;
  /** RSI(2) strict-overbought trip line (#237). Default 90, bounded [50, 100]. */
  readonly taExhaustionRsiThreshold?: number;
  /** Minimum position age before the TA-exhaustion EXIT may fire (#237).
   *  0 disables the floor (default). */
  readonly taExhaustionMinHoldMs?: number;
  /** Required projected net P&L buffer above modeled close costs for the
   *  TA-exhaustion EXIT, USD. Default 0 (non-negative profit-only gate);
   *  a positive value requires a profit cushion after all modeled costs. */
  readonly taExhaustionMinNetUsd?: number;
  /** Relative minimum projected net P&L floor as a fraction of depositedUsd
   *  (default 0.01 = 1%; 0 disables). Effective floor is
   *  `max(taExhaustionMinNetUsd, depositedUsd * taExhaustionMinNetPct)`. */
  readonly taExhaustionMinNetPct?: number;
  /** Floor the TA exit at the position's dynamic economic maturity
   *  (break-even hold from realized fees, hold-policy) in addition to
   *  `taExhaustionMinHoldMs`. Default true: without it the gate fired at
   *  median 0.9h holds — before fees could cover the round trip — making
   *  it a price-noise exit that paid certain costs. False restores the
   *  static-only floor. */
  readonly taExhaustionMaturityFloor?: boolean;
  /** Bear-market TA lane master switch (engine/ta-signals.ts): extended-top /
   *  broken-support ENTER damper + profitable-only TA profit-lock EXIT.
   *  Default true, fail-open on cold/junk history. */
  readonly taGateEnabled?: boolean;
  /** Low-volume limit-proxy dip entries at support (below-market,
   *  single-sided X; NOT a W14 limit order). Default true. */
  readonly taLimitProxyEnabled?: boolean;
  /** Turnover (volume24h/tvl) below which the limit proxy applies. Default 0.1. */
  readonly taLimitProxyMaxTurnover?: number;
  /** Limit-proxy dip below market (fraction). Default 0.03, bounded [0.005, 0.25]. */
  readonly taLimitDipPct?: number;
  /** ATH proximity at/above which ENTRY_STRATEGY_TYPE=auto flips to bidask.
   *  Default 0.95, bounded [0.8, 1]. */
  readonly taAthBidaskThreshold?: number;
  readonly backtestTolerateEmptyBins?: boolean;
  /** How many top-ranked market pools are actively scanned each cycle. */
  readonly marketScanTopK?: number;
  /** Hard cap on market-scan pools in the active scan set. */
  readonly marketScanMaxPools?: number;
  /** Max pools per unordered token pair kept in the market ranking (AX-S
   *  pair dedup: one pair's bin-step variants must not fill TOP_K). 0 =
   *  unlimited/disabled. Default 2. */
  readonly marketScanMaxPoolsPerPair: number;
  /** Exclude stable-stable pairs (both legs allowlisted stables, no SOL) from
   *  market-scan admission. Opt-in, default false. */
  readonly marketScanExcludeStablePairs?: boolean;
  /** Minimum holders for a non-stable, non-SOL leg to pass the market gate
   *  (rug/IL-safety pre-filter; the per-pool token-risk overlay still runs). */
  readonly marketScanMinHolders: number;
  /** Established-coin floor: minimum KNOWN market cap (USD) for a
   *  non-stable, non-SOL leg to pass the market gate. 0/absent disables. */
  readonly marketScanMinTokenMarketCapUsd?: number;
  /** Dead-cat-bounce / macro-downtrend chart guard switch (default true).
   *  Rejects a non-major leg with a known 24h-high drawdown + red 24h trend or
   *  a sharp 1h green bounce inside a red 24h trend; major pairs are exempt and
   *  unknown chart/mcap metadata fails open. `false` leaves only the mcap floor
   *  active. Layered (env / config.toml / profile / DB), so an operator pin is
   *  honored rather than read straight from `process.env`. */
  readonly deadCatBounceGuardEnabled?: boolean;
  /** Hot-lane hard gate: reject a market candidate when a non-stable, non-SOL
   *  leg still has a live mint authority (not renounced) — dev can mint+dump.
   *  Advisory in the standalone token-risk overlay; here it is a hard reject
   *  for the market/runner lane. Default true. */
  readonly marketScanRequireRenouncedMint?: boolean;
  /** Verified-scale exemption for the renounce gate: a live-mint-authority leg
   *  is exempt when Data-API-verified AND pool TVL clears this (tokenized
   *  equities and bridged majors retain mint authority by design). 0 disables
   *  (strict binary). Default 100000. */
  readonly marketScanVerifiedExemptMinTvlUsd?: number;
  /** AX-R size-capped runner exemption for the renounce gate: when on, a
   *  market-scan RUNNER pool (datapi-measured fee APR at/above the runner
   *  floor, persistence-confirmed) whose live-mint-authority leg has freeze
   *  authority disabled and a real holder base is exempted from the renounce
   *  reject — brand-new memecoin pools carry a live mint authority until the
   *  dev renounces, which is exactly the hottest runner cohort. The exempt
   *  entry is size-capped (next field); blacklist/freeze/token-risk gates
   *  still apply downstream unchanged. Default false (fail-closed). */
  readonly marketScanAllowMintAuthorityRunner?: boolean;
  /** AX-R cap (USD) on a mint-authority-exempt runner entry: the launch
   *  entry size is clamped to this when the pool entered via the runner
   *  exemption. 0 disables the exemption entirely. Default 25. */
  readonly marketScanMintAuthorityRunnerMaxSizeUsd?: number;
  /** Fraction of equity that runner clamp may reach; 0 = off (static). */
  readonly marketScanMintAuthorityRunnerMaxSizePct?: number;
  /** Hot-lane hard gate: reject a market candidate younger than this many
   *  hours (rug-factory filter — brand-new pools are the ruin tail; the runner
   *  lane should trade proven-age pools only). 0 disables. Default 24. */
  readonly marketScanMinPoolAgeHours: number;
  /** Skip pools with bin step below this (ultra-fine bins churn). Default 2. */
  readonly marketScanMinBinStep: number;
  /** Skip pools with bin step above this. Default 200. */
  readonly marketScanMaxBinStep: number;

  // ─── Launch-scan mode (hot-DLMM-pool launch radar) ─────────────────────
  // When enabled, the engine refreshes a discovery snapshot of the hottest
  // YOUNG DLMM pools (fee-yield-ranked) and runs them through the pure
  // launch gate. Radar/screening only in v1 — no execution wiring.
  readonly launchScanEnabled?: boolean;
  /** How often the launch radar re-discovers and re-gates. Default 2 min;
   *  minimum 10 s. */
  readonly launchScanRefreshIntervalMs?: number;
  /** Top-N launch pools logged per refresh. Default 30 (1..200). */
  readonly launchScanTopK?: number;
  /** Candidate universe fetched per refresh BEFORE gating. Effective fetch
   *  width is max(this value, LAUNCH_SCAN_TOP_K), so candidates beyond the
   *  default 100 can fill requested top-K slots when fewer than top-K pass.
   *  Default 100 (1..1000) — BR2: 500 cost ~0.79 MB raw per 120 s radar
   *  fetch (≈569 MB/day) for candidates that often do not pass the gate. */
  readonly launchScanUniverseSize?: number;
  /** Minimum TVL for a launch pool. Default $5K. */
  readonly launchScanMinTvlUsd?: number;
  /** Maximum TVL — above this the pool is established, not a launch. Default $1M. */
  readonly launchScanMaxTvlUsd?: number;
  /** Wash guard: reject launch pools with volume1h/tvl above this. Default 50 (was hardcoded). */
  readonly launchScanMaxTurnover?: number;
  /** Maximum pool age in hours (from pool creation). Default 24 (1..72). */
  readonly launchScanMaxAgeHours?: number;
  /** Minimum 1h volume (USD) for a launch pool. Default $5K. */
  readonly launchScanMinVolume1hUsd?: number;
  /** Minimum base fee percent (pool_config.base_fee_pct). Default 1%. */
  readonly launchScanMinBaseFeePct?: number;
  /** Skip pools with bin step below this. Default 50. */
  readonly launchScanMinBinStep?: number;
  /** Skip pools with bin step above this. Default 200. */
  readonly launchScanMaxBinStep?: number;

  // ─── Raydium read-only observability radar (NO execution) ───────────────
  // When enabled, the engine periodically fetches top Raydium pools (Raydium
  // API v3 + DexScreener age enrichment) and persists them in the isolated
  // `raydium_pool_snapshots` table. Never adds pools to the scan set or any
  // Meteora DLMM decision/risk/execution path. Default false.
  readonly raydiumRadarEnabled?: boolean;
  /** Raydium radar refresh interval (ms). Default 300000; min 10000. */
  readonly raydiumRadarRefreshIntervalMs?: number;
  /** How many top Raydium pools to snapshot per refresh. Default 20 (1..100). */
  readonly raydiumRadarTopK?: number;

  // ─── Raydium paper-only CLMM lane (simulation; NO live execution) ───────
  // Opt-in paper-first prototype. Runs ONLY when PAPER_TRADING=true and
  // RAYDIUM_PAPER_ENABLED=true; positions live in the isolated
  // `raydium_paper_positions` table. Never touches wallet, live execution,
  // Meteora positions, or Meteora paper cash.
  readonly raydiumPaperEnabled?: boolean;
  readonly raydiumPaperPortfolioUsd?: number;
  readonly raydiumPaperEntrySizeUsd?: number;
  readonly raydiumPaperMaxOpenPositions?: number;
  readonly raydiumPaperTopK?: number;
  readonly raydiumPaperRefreshIntervalMs?: number;
  readonly raydiumPaperMinTvlUsd?: number;
  readonly raydiumPaperMinFeeAprPct?: number;
  readonly raydiumPaperMinPoolAgeHours?: number;
  readonly raydiumPaperRangeHalfWidthPct?: number;
  readonly raydiumPaperTakeProfitPct?: number;
  readonly raydiumPaperStopLossPct?: number;
  readonly raydiumPaperMaxHoldHours?: number;
  /** Per-pool loss cooldown after a losing close (ms, 0 = off, 0..604800000). */
  readonly raydiumPaperLossCooldownMs?: number;
  /** Trailing take-profit activation gain fraction (0 = off, 0..1; armed only with drop < activation < 1). */
  readonly raydiumPaperTrailingTpActivationPct?: number;
  /** Trailing take-profit pullback fraction from peak (0 = off, 0..1). */
  readonly raydiumPaperTrailingTpDropPct?: number;
  /** Per-pool loss cooldown after a losing close (ms, 0 = off, 0..604800000). */
  readonly orcaPaperLossCooldownMs?: number;
  /** Trailing take-profit activation gain fraction (0 = off, 0..1; armed only with drop < activation < 1). */
  readonly orcaPaperTrailingTpActivationPct?: number;
  /** Trailing take-profit pullback fraction from peak (0 = off, 0..1). */
  readonly orcaPaperTrailingTpDropPct?: number;

  // ─── Meteora DLMM Pro paper-only lane (simulation; NO live execution) ────
  // Opt-in paper-first lane. Runs ONLY when PAPER_TRADING=true and
  // DLMM_PRO_PAPER_ENABLED=true; positions live in the isolated
  // `dlmm_pro_paper_positions` table. Never touches wallet, live execution,
  // Meteora positions, or Meteora paper cash.
  readonly dlmmProPaperEnabled?: boolean;
  readonly dlmmProPaperPortfolioUsd?: number;
  readonly dlmmProPaperEntrySizeUsd?: number;
  readonly dlmmProPaperMaxOpenPositions?: number;
  readonly dlmmProPaperTopK?: number;
  readonly dlmmProPaperRefreshIntervalMs?: number;
  readonly dlmmProPaperMinTvlUsd?: number;
  readonly dlmmProPaperMinFeeAprPct?: number;
  readonly dlmmProPaperMinPoolAgeHours?: number;
  /** Paper admission ceiling on pool age in hours (0 = off; young-pool launch mode). */
  readonly dlmmProPaperMaxPoolAgeHours?: number;
  /** Paper admission: require SOL-quoted pools (tokenY = SOL). Default false. */
  readonly dlmmProPaperSolQuoteOnly?: boolean;
  /** Paper admission: minimum API 30m volume USD (0 = off). */
  readonly dlmmProPaperMinVolume30mUsd?: number;
  /** Paper admission: minimum API 30m fee/TVL ratio percent (0 = off). */
  readonly dlmmProPaperMinFeeTvl30mPct?: number;
  /** Paper admission: minimum API 1h fee/TVL ratio percent (0 = off). */
  readonly dlmmProPaperMinFeeTvl1hPct?: number;
  /** Paper admission: minimum measured base fee percent (0 = off). */
  readonly dlmmProPaperMinBaseFeePct?: number;
  /** Paper admission: require non-empty launchpad provenance. Default false. */
  readonly dlmmProPaperRequireLaunchpad?: boolean;
  /** Paper admission: require the provider's fee-scheduler flag. Default false. */
  readonly dlmmProPaperRequireFeeScheduler?: boolean;
  /** Admit scheduler-flagged pools on measured short-window fee/TVL. Default false. */
  readonly dlmmProPaperSchedulerMeasuredFeeBasis?: boolean;
  readonly dlmmProPaperHoldHorizonHours?: number;
  readonly dlmmProPaperRangeHalfWidthPct?: number;
  readonly dlmmProPaperTakeProfitPct?: number;
  readonly dlmmProPaperStopLossPct?: number;
  readonly dlmmProPaperMaxHoldHours?: number;
  /** Per-pool loss cooldown after a losing close (ms, 0 = off, 0..604800000). */
  readonly dlmmProPaperLossCooldownMs?: number;
  /** Trailing take-profit activation gain fraction (0 = off, 0..1; armed only with drop < activation < 1). */
  readonly dlmmProPaperTrailingTpActivationPct?: number;
  /** Trailing take-profit pullback fraction from peak (0 = off, 0..1). */
  readonly dlmmProPaperTrailingTpDropPct?: number;
  /** Explicit DLMM Pro pools to observe (comma-separated pubkeys). Empty = top-pools list. */
  readonly dlmmProPaperPools?: ReadonlyArray<string>;
  /** Optional base-URL override for the keyless DLMM Pro read-only API. */
  readonly dlmmProApiUrl?: string;
  /**
   * Opt-in Meteora DLMM Pro live-execution seam (default false). The venue
   * stays `paper-only` in `engine/venues/registry.ts`; enabling this flag only
   * arms `engine/dlmm-pro-live.ts` (paper mode, missing wallet, or no SDK port
   * still refuses every action).
   */
  readonly dlmmProLiveEnabled?: boolean;
  /**
   * Hard canary ticket cap for live DLMM Pro ENTERs (default 25; 5..500).
   * A caller-requested size is clamped down to this value, never raised.
   */
  readonly dlmmProLiveMaxSizeUsd?: number;
  /**
   * Hard live DLMM Pro open-position cap (default 1; 1..5). Independent of
   * `MAX_OPEN_POSITIONS`; ENTER is refused at the cap, EXIT is never capped.
   */
  readonly dlmmProLiveMaxOpenPositions?: number;
  /**
   * Live-only range-width override (fraction, 0..0.5). 0 = inherit
   * `DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT`; > 0 shrinks the live tick band.
   */
  readonly dlmmProLiveRangeHalfWidthPct?: number;
  /** Live-only hold timebox override in hours (0..168); 0 = inherit paper. */
  readonly dlmmProLiveMaxHoldHours?: number;
  /** Live ENTER base-fee floor percent (0..20); 0 = off. Unknown fails closed. */
  readonly dlmmProLiveMinBaseFeePct?: number;
  /** Live ENTER maximum pool TVL USD (0..100M); 0 = off. Small tickets are diluted in deep pools. */
  readonly dlmmProLiveMaxTvlUsd?: number;
  /** Live ENTER round-trip overhead payback multiple (0..20); 0 = off. */
  readonly dlmmProLiveOverheadPaybackMult?: number;
  /** Above-range idle EXIT grace in ms (0..86,400,000); 0 = off. */
  readonly dlmmProLiveAboveRangeGraceMs?: number;
  // ─── EVM micro-canary live lane (Base / BSC, isolated from Solana) ────────
  /**
   * Opt-in EVM micro-canary live lane (default false). Independent of Solana
   * `PAPER_TRADING`: the Solana live/paper mode never arms or disarms it.
   */
  readonly evmLiveEnabled?: boolean;
  /** Settlement chain for the EVM micro-canary: Base/USDC or BSC/USDT. */
  readonly evmLiveChain?: "base" | "bsc";
  /**
   * Hard micro-canary ticket cap in USD (default 20; 1..20). Clamped to
   * `EVM_LIVE_HARD_MAX_SIZE_USD` at config load AND DB config set.
   */
  readonly evmLiveMaxSizeUsd?: number;
  /**
   * Hard micro-canary open-position cap (default 1; 1..1). Clamped to
   * `EVM_LIVE_HARD_MAX_OPEN_POSITIONS` at config load AND DB config set.
   */
  readonly evmLiveMaxOpenPositions?: number;
  /** Hard per-transaction gas cap in USD (default 0.5; 0.01..5). */
  readonly evmLiveMaxGasUsd?: number;
  /**
   * Run a parallel paper shadow beside the live micro-canary (default true) so
   * live-vs-paper drift is measurable from day one.
   */
  readonly evmShadowPaperEnabled?: boolean;
  /**
   * Operator-approved pool allowlist for the autonomous lane. The lane acts
   * only on these pools; empty (default) leaves it idle even when enabled.
   * Malformed addresses fail config load.
   */
  readonly evmLivePools?: ReadonlyArray<string>;
  /** Autonomous lane cadence in ms (default 300000, floor 60000). */
  readonly evmLiveScanIntervalMs?: number;
  /** Maximum hold before the lane closes a position in ms (default 7200000, floor 600000). */
  readonly evmLiveMaxHoldMs?: number;
  /** Per-pool re-entry cooldown in ms after the pool's latest lane activity (default 1800000). */
  readonly evmLiveEntryCooldownMs?: number;
  /** Daily ENTER cap (default 12, clamped 1..100). Blocks ENTER only. */
  readonly evmLiveMaxDailyEntries?: number;
  /** Daily realized-loss cap in USD (default 5, clamped 0..20; 0 = any loss blocks ENTER). */
  readonly evmLiveMaxDailyLossUsd?: number;
  /** Daily gas cap in USD (default 2, clamped 0..10). Blocks ENTER only. */
  readonly evmLiveMaxDailyGasUsd?: number;
  /** Mark drawdown fraction that forces an EXIT (default 0.10, clamped 0.02..0.35). */
  readonly evmLiveExitLossPct?: number;
  /** Far band edge as a drop from spot (default 0.25). */
  readonly evmLiveRangeLowerDropPct?: number;
  /** Near band edge as a drop from spot (default 0.01). */
  readonly evmLiveRangeUpperDropPct?: number;
  /**
   * Operator-supplied native-asset USD price used to price the per-transaction
   * gas ceiling (default 0 = unset). The guardrails refuse to transact without
   * a price, so the lane idles rather than inventing one.
   */
  readonly evmLiveNativePriceUsd?: number;
}
