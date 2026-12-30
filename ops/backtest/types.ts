/** Shared types for the backtest CLI, replay driver, and reports. */
import type { MetricBootstrapCi, StressScenario } from "../../engine/fidelity-calibration.js";
import type { PnlDecomposition } from "../../engine/execution-reality.js";
import type { BacktestResult, BinArray, EntryStrategySpec, PoolState } from "../../engine/types.js";

export interface HistoryTick {
  pool: PoolState;
  binArray: BinArray;
}

export interface BacktestConfig {
  halfWidth: number;
  driftThreshold: number;
  minHoldTicks: number;
  minNetBenefitUsd: number;
  maxRebalances: number;
  maxPositionsPerPool: number;
  /** Optional round-trip execution costs; omitted values preserve zero-cost behavior. */
  entryCostBps?: number | undefined;
  exitCostBps?: number | undefined;
  fixedActionCostUsd?: number | undefined;
  /**
   * Trailing-stop distance as a fraction (0.07 = 7% below peak). Omitted
   * preserves the historical replay default of 0.10. The live engine reads
   * TRAILING_STOP_PCT from config; this exists so offline replay can sweep
   * the stop distance against real snapshots before a paper/live change.
   */
  trailingStopPct?: number;
  /**
   * Consecutive breach cycles the equity trailing stop must persist before
   * firing (live TRAILING_STOP_CONFIRM_CYCLES). Omitted = live default 2.
   * Set 1 for the pre-confirm immediate-fire replay behavior.
   */
  trailingStopConfirmCycles?: number;
  /**
   * Pool cooldown arms (AX-X replay parity). Each defaults to 0 = no block, so
   * an unconfigured replay is unchanged; pass the live values to measure what a
   * cooldown policy would have done (see `ops/backtest/cooldowns.ts`).
   */
  oorCooldownMs?: number | undefined;
  repeatOorCooldownMs?: number | undefined;
  maxOorCooldownExits?: number | undefined;
  lossCapCooldownMs?: number | undefined;
  minReentryCooldownMs?: number | undefined;
  /** Consecutive priced losing closes that trip the replay breaker. 0 = off. */
  consecutiveLossLimit?: number | undefined;
  consecutiveLossCooldownMs?: number | undefined;
  /**
   * TA-exhaustion EXIT knobs mirroring live config defaults (all optional;
   * absent = live defaults: enabled, RSI>90, no static hold, maturity floor
   * on with 12h fallback, profit-only P&L gate, round-trip costs swap 0.005
   * / harvest $0.01 / tx $0.001 as config-service populates them).
   */
  taExhaustionEnabled?: boolean;
  taRsiThreshold?: number;
  taMinHoldMs?: number;
  taMinNetUsd?: number;
  taMinNetPct?: number;
  taMaturityFloor?: boolean;
  minYieldExitAgeMs?: number | undefined;
  taRoundTripSwapCostPct?: number;
  taRoundTripHarvestCostUsd?: number;
  taRoundTripTxCostUsd?: number;
  taConversionCostPct?: number;
  /** Yield-regression EXIT (BR9): decay threshold fraction (live default 0.5). */
  yieldRegressionPct?: number | undefined;
  /**
   * Position loss cap (AX-X `[position-loss-cap]`): age-free EXIT at
   * −(deposited × fraction). Omitted/0 = off, so an unconfigured replay keeps
   * its pre-parity close sequence; pass 0.35 for live parity. Also the exit
   * `--loss-cap-cooldown-ms` cools down after.
   */
  maxPositionLossPct?: number | undefined;
  /**
   * Volume-authenticity threshold (BR11 EXIT + AX-P pre-filter ENTER): absent
   * = static default 0.7.
   */
  volumeAuthThreshold?: number | undefined;
  /**
   * Volume-authenticity ENTER floor (live `ENTRY_VOLUME_AUTH_MIN`). Absent =
   * the shipped default 0.85; the replay kernel raises it to the effective
   * `volumeAuthThreshold` exactly like live config resolution.
   */
  entryVolumeAuthMin?: number | undefined;
  /**
   * Entry pre-filter bin-utilization floor (AX-P): absent = static default
   * 0.3. Mirrors live gatePoolQuality's laneT.minBinUtilization. The measured
   * candidate gate's hardcoded 0.4 (evaluateCandidateGates, live-identical)
   * is NOT affected by evolved values — documented divergence boundary.
   */
  minBinUtilization?: number | undefined;
  /** Expected-profit ENTER gate (BR10): holding override ms + min-net allowance. */
  expectedProfitHoldingMs?: number | undefined;
  expectedProfitMinNetUsd?: number | undefined;
  /** Cold-start time-in-range prior for the expected-profit gate (fraction < 1). */
  expectedProfitColdStartInRangePct?: number | undefined;
  minRebalanceIntervalMs?: number | undefined;
  /** Hold-bias suppression for fee/IL + yield-regression + fee-decay exits (live default off). */
  holdBiasEnabled?: boolean;
  /** Normal-lane 1h-fee decay EXIT (#575): live default off. */
  feeDecayExitEnabled?: boolean;
  feeDecayExitPct?: number | undefined;
  feeDecayExitMinAgeMs?: number | undefined;
  /**
   * Price-coverage floor for the entry range half-width (percent each side),
   * mirroring the engine's MIN_RANGE_HALF_WIDTH_PCT. When > 0, the effective
   * half-width is max(halfWidth, halfWidthForPriceCoveragePct(binStep, pct)) —
   * so a fine-binStep pool (SOL/USDC binStep 4) is never stuck at ±1% price
   * coverage no matter how the fixed bin-count halfWidth is set. 0 = off
   * (fixed bin-count behavior). Lets the backtest prove out whether a
   * price-coverage floor actually curbs the out-of-range IL bleed.
   */
  minPriceCoveragePct?: number;
  /**
   * When a snapshot's bin array is empty, bin utilization is UNKNOWN (not 0).
   * Default true: the pre-filter skips the bin-util requirement so the replay
   * admits (paper DB stores bins:[] for every row). False degrades the unknown
   * to 0 and rejects exactly as before — parity with the pre-fix replay.
   */
  backtestTolerateEmptyBins?: boolean;
  /**
   * IL-dominance fast EXIT (W15 seam), mirroring the live engine's
   * IL_PROTECTION_ENABLED=true default. When on, an out-of-range position exits
   * as soon as its range-aware IL (HODL − LP value) exceeds cumulative fees ×
   * factor and the USD floor — capping the unbounded out-of-range IL bleed.
   */
  ilProtectionEnabled?: boolean;
  ilDominanceExitFactor?: number;
  ilDominanceMinUsd?: number;
  /**
   * Concentration-aware fee share. The default fee model returns a
   * width-independent share (position size ÷ pool TVL) whenever the range is
   * in-range — a real DLMM position that spreads its liquidity over many bins
   * captures a SMALLER fraction of active-bin fees per dollar. When this is set
   * to the baseline (narrow) half-width, the per-tick share is scaled by
   * min(1, refWidth ÷ effectiveWidth), so a range diluted k× captures ~1/k of
   * the fee income the width-independent model assigns. Puts a conservative
   * floor on the fee side of any range-widening profitability claim.
   */
  feeShareDilutionRefWidth?: number;
  /**
   * Accrue fees from non-datapi ticks (modeled gecko / fabricated heuristic).
   * Default false — replay parity with live paper accrual, which is
   * datapi-only: fabricated fees booked as PnL flattered every replay sweep
   * (and heuristic snapshots dominate during Data API outages). The
   * synthetic source sets this true explicitly: its ticks are fixtures, not
   * parity claims, and its goldens depend on the accrual.
   */
  accrueUnmeasuredFees?: boolean;
  /**
   * ENTER-chain knobs mirroring live config defaults (all optional; absent =
   * live defaults — minFeeIlRatio 1.2, score threshold 1.8, confidence 0.65,
   * maxEntrySize $500, entry floor $10, drift floor −8, min TVL $50k,
   * momentum ref 20 / boost 0.05). Evolved signal WEIGHTS are not replayed —
   * documented divergence.
   */
  minFeeIlRatio?: number | undefined;
  weightedEntryScoreThreshold?: number | undefined;
  confidenceThreshold?: number | undefined;
  maxEntrySizeUsd?: number | undefined;
  /** Dynamic max ceiling as a fraction of equity (0/absent = off). */
  maxEntrySizePct?: number | undefined;
  /**
   * Deposit (USD) for the passive benchmarks (computePassiveBenchmarks):
   * both lanes enter at the first tick with this size. Absent falls back to
   * maxEntrySizeUsd, then to the replay proposed-size default ($2,000).
   */
  benchmarkDepositUsd?: number | undefined;
  entrySizeFloorUsd?: number | undefined;
  /** AX-X min ticket (0/absent = off), mirrored from MIN_ENTRY_SIZE_USD. */
  minEntrySizeUsd?: number | undefined;
  /** Dynamic min floor as a fraction of equity (0/absent = off). */
  minEntrySizePct?: number | undefined;
  maxNegativeDriftBins?: number | undefined;
  minPoolTvlUsd?: number | undefined;
  momentumReferenceBins?: number | undefined;
  momentumConfBoost?: number | undefined;
  /**
   * Hot-window lane (AX-P). Default false (absent = off): normal-lane replay
   * — and the synthetic golden — are byte-identical. When enabled, a flat
   * pool meeting the live evaluateHotWindowEnter printing/depth conditions
   * (measured datapi 1h fee/TVL ratio from the tick's captured fee windows,
   * depth band) enters at the lane's fixed size with positionMode
   * "hot-window", BYPASSING the normal TVL pre-filter/candidate gates (live
   * lane ownership: gatePoolQuality keeps the pool alive for the lane even
   * when the normal pre-filter fails). Held hot positions exit ONLY via the
   * live lifecycle halt > oor > timebox (kernel). Absent fields = live
   * config-service defaults (entry $30, TVL band $500–$25k, printing floor
   * 1%/h, share 0.5%–5%, hold 30m, 30 trips/day, $3 daily-loss halt, max
   * 2 open — the last trivially satisfied by the driver's single position).
   * NOT mirrored: the flash volume-spike trigger B (needs the live flash
   * config + DB snapshot baseline window; tick volumes alone can't
   * reproduce its measured-source window semantics faithfully), the
   * wallet/cooldown/wash/token-risk ENTER gates live still runs on hot
   * entries, and per-lane evolved thresholds (replay has one lane input set).
   */
  hotWindowEnabled?: boolean;
  hotWindowEntrySizeUsd?: number | undefined;
  hotWindowMaxPoolTvlUsd?: number | undefined;
  hotWindowMinPoolTvlUsd?: number | undefined;
  hotWindowPrintingRatio1h?: number | undefined;
  hotWindowMinSharePct?: number | undefined;
  hotWindowMaxSharePct?: number | undefined;
  hotWindowHoldMaxMs?: number | undefined;
  hotWindowMaxTripsPerDay?: number | undefined;
  hotWindowDailyLossHaltUsd?: number | undefined;
  hotWindowMaxOpen?: number | undefined;
  /**
   * Hot-window single-sided SOL below-market bid (opt-in live lane, modeled
   * in replay): geometry via the StrategyLane `sizeAndRange` dispatch
   * (`resolveHotWindowSolBidBand`) and the geometric halt > oor/runaway >
   * timebox exit verdict. Absent/false = the lane's symmetric two-sided
   * entry, byte-identical to the pre-lane replay.
   */
  hotWindowSingleSidedSolEnabled?: boolean | undefined;
  hotWindowSolBidDepthPct?: number | undefined;
  hotWindowSolBidTopOffsetPct?: number | undefined;
  hotWindowSolBidRunawayPct?: number | undefined;
  hotWindowSolBidExitOnBelowRange?: boolean | undefined;
  /**
   * Normal-lane take-profit target (`TAKE_PROFIT_ENABLED` / `TAKE_PROFIT_PCT`):
   * a normal-lane ENTER arms the single-rung TP ladder
   * (`resolveNormalEnterTpLadder` at entry price × (1 + pct)) and the held
   * position EXITs with a `[tp-target]` reason once the tick price reaches it
   * AND the projected net PnL clears `takeProfitMinNetUsd` (0 disables the
   * floor). Absent/false = no ladder, byte-identical to the pre-lane replay.
   */
  takeProfitEnabled?: boolean | undefined;
  takeProfitPct?: number | undefined;
  takeProfitMinNetUsd?: number | undefined;
  /**
   * TP re-arm (`TP_REARM_ENABLED`): a verified winning `[tp-target]` close
   * skips the pool cooldown and arms a re-arm window; the next normal ENTER
   * inside the window is a below-market single-sided Y bid ladder
   * (`planTpRearm` dip offset, `TP_REARM_DIP_PCT`). Absent/false = the plain
   * exit cooldown and the symmetric entry band.
   */
  tpRearmEnabled?: boolean | undefined;
  tpRearmWindowMs?: number | undefined;
  tpRearmDipPct?: number | undefined;
  /** Win-reentry realized-net floor gating both TP re-arm and its skipped cooldown. */
  winReentryMinNetUsd?: number | undefined;
  /**
   * Deposit distribution stamped on replay normal-lane ENTERs (live
   * `ENTRY_STRATEGY_TYPE`). `bidask` is the input shape the bid-ask flip
   * REBALANCE (`BIDASK_FLIP_ENABLED`) acts on. Replay resolves `auto` to
   * `spot` (the live per-pool TA/volatility pick needs an external TA signal
   * offline — documented divergence). Absent = `spot`, byte-identical to the
   * pre-lane replay.
   */
  entryDistribution?: EntryStrategySpec | undefined;
  /**
   * Bid-ask flip-up REBALANCE (`BIDASK_FLIP_ENABLED`): an OOR-below
   * `entryDistribution="bidask"` position is re-listed as an ask ladder
   * wholly above the active bin (`evaluateBidaskFlip` / `planBidaskFlipRange`).
   * Absent/false = no flip path, byte-identical to the pre-lane replay.
   */
  bidaskFlipEnabled?: boolean | undefined;
  bidaskFlipHalfWidthBins?: number | undefined;
  bidaskFlipGapBins?: number | undefined;
  bidaskFlipMinFeeDensity?: number | undefined;
  bidaskFlipMaxDrawdown24hPct?: number | undefined;
  bidaskFlipCooldownMs?: number | undefined;
  /**
   * Normal-lane below-spot one-sided BidAsk entry
   * (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED`): a non-major SOL-quoted pool's
   * normal ENTER is a resting single-sided Y bid whose band sits wholly below
   * the active bin (`resolveNormalBelowSpotBidAskPlanKernel` geometry), stamped
   * `positionMode: "normal-bidask"` and `entryDistribution: "bidask"`. An
   * unfilled resting bid stays above its band (no generic recenter/drift
   * artifact) and exits only via the resting-bid lifecycle (runaway /
   * timebox). Absent/false = the centered Spot entry, byte-identical to the
   * pre-lane replay.
   */
  normalEntryBelowSpotBidaskEnabled?: boolean | undefined;
  normalBidaskTopOffsetPct?: number | undefined;
  normalBidaskMinBandBins?: number | undefined;
  normalBidaskRunawayPct?: number | undefined;
  normalBidaskMaxHoldHours?: number | undefined;
  /**
   * Paper-only SOL deep-bid research lane (`SOL_BID_RESEARCH_ENABLED`): a
   * launch-lane single-sided SOL bid band below market
   * (`resolveSolBidBand`), a sticky fill marker (active bin at/below the
   * band's upper edge or booked fees), a chase-up reprice clock for an
   * unfilled bid (`planRunnerChaseUp`), the launch lifecycle exits once
   * filled (`launchPositionExit`), and the research close-cost model
   * (`solBidPaperCloseCostsUsd`). Absent/false = no research lane,
   * byte-identical to the pre-lane replay.
   */
  solBidResearchEnabled?: boolean | undefined;
  solBidResearchDepthPct?: number | undefined;
  solBidResearchExitSwapCostPct?: number | undefined;
  /** Launch-lane sizing knobs for the research entry (`launchEntrySizeUsd`). */
  launchPositionMaxSizeUsd?: number | undefined;
  entrySizeWalletFraction?: number | undefined;
  entrySizeTvlFraction?: number | undefined;
  /** Replay launch-lane admission proxy: live needs the launch radar; see simulator. */
  launchExecutionEnabled?: boolean | undefined;
  launchTimeboxHours?: number | undefined;
  launchVolumeDecayExitPct?: number | undefined;
  launchRunnerDrawdownPct?: number | undefined;
  launchExitDrawdownPct?: number | undefined;
  launchStaleExitMinutes?: number | undefined;
  launchTakeProfitPct?: number | undefined;
  /** Runner chase-up reprice clock (research lane): every N bins above the anchor. */
  runnerChaseUpEnabled?: boolean | undefined;
  runnerChaseUpEveryBins?: number | undefined;
  marketScanRunnerMinDriftBins?: number | undefined;
  /** W3-FIDELITY: execution-reality model knobs (shared with paper trading). */
  paperSwapCostPct?: number | undefined;
  paperTxCostUsd?: number | undefined;
  paperPriorityFeeUsd?: number | undefined;
  paperRentLockLamports?: number | undefined;
  paperExitShortfallBps?: number | undefined;
  paperHarvestCostUsd?: number | undefined;
  paperConversionCostPct?: number | undefined;
  paperFeeDestination?: string | undefined;
  paperUseLiveSolPrice?: boolean | undefined;
  maxExitImpactPct?: number | undefined;
  solPriceUsd?: number | undefined;
  /** Stress multipliers: slippage scales swap/shortfall legs; haircut scales fees. */
  slippageMultiplier?: number | undefined;
  feeHaircutPct?: number | undefined;
  /** Live risk/range parameters loaded from AppConfig (B4). */
  stopLossPct?: number | undefined;
  maxPerPoolAllocationPct?: number | undefined;
  maxRebalanceRangeBins?: number | undefined;
}

/**
 * BacktestResult as returned by runBacktestFromTicks: always carries the
 * passive benchmarks beside the strategy result. The engine BacktestResult
 * type is unchanged (this module cannot widen it), so the intersection is
 * declared here; it stays assignable to BacktestResult for every consumer.
 */
export type BacktestResultWithPassiveBenchmarks = BacktestResult & {
  readonly passiveBenchmarks: PassiveBenchmarksByPool;
  /** W3-FIDELITY explicit 4-part PnL decomposition (invariant-enforcing). */
  readonly pnlDecomposition: PnlDecomposition;
  /** Dynamic replay trades so callers can bootstrap CIs over closed outcomes. */
  readonly tradePnls: ReadonlyArray<number>;
};

/** Terminal mark of the static manual LP lane. `feesUsd` is pinned to 0 (value-only). */
export interface ManualLpBenchmark {
  readonly endValueUsd: number;
  readonly pnlUsd: number;
  /** Always 0: no fee accrual is modeled for the passive lane (see above). */
  readonly feesUsd: 0;
}

/** Terminal mark of the 50/50 pair-HODL lane. */
export interface PairHodlBenchmark {
  readonly endValueUsd: number;
  readonly pnlUsd: number;
}

/** Both passive lanes for one pool over one tick strip. */
export interface PassiveBenchmarks {
  readonly poolAddress: string;
  readonly depositUsd: number;
  readonly manualLp: ManualLpBenchmark;
  readonly pairHodl: PairHodlBenchmark;
}

/** Passive benchmarks keyed by pool address (empty when no pool has ticks). */
export type PassiveBenchmarksByPool = Readonly<Record<string, PassiveBenchmarks>>;

/**
 * Deposit resolution inputs for computePassiveBenchmarks. Precedence:
 * depositUsd > benchmarkDepositUsd (the BacktestConfig field) >
 * positionSizeUsd > maxEntrySizeUsd > the replay proposed-size default.
 * A BacktestConfig satisfies this structurally.
 */
export interface PassiveBenchmarkConfig {
  readonly depositUsd?: number | undefined;
  readonly benchmarkDepositUsd?: number | undefined;
  readonly positionSizeUsd?: number | undefined;
  readonly maxEntrySizeUsd?: number | undefined;
}

/** Owner type for one named sweep configuration. */
export interface NamedBacktestConfig {
  readonly name: string;
  readonly cfg: BacktestConfig;
}

export interface StressScenarioResult {
  readonly scenario: StressScenario;
  readonly netPnlUsd: number;
  readonly totalFeesUsd: number;
  readonly profitFactor: number | null;
}

export interface WalkForwardBacktest {
  readonly splitIndex: number;
  readonly trainTicks: number;
  readonly testTicks: number;
  readonly selectedConfig: string;
  readonly trainResult: BacktestResult | null;
  readonly testResult: BacktestResult | null;
}

export interface BacktestConfigReport {
  readonly name: string;
  readonly result: BacktestResultWithPassiveBenchmarks;
  readonly netPnlCi: MetricBootstrapCi;
  readonly profitFactorCi: MetricBootstrapCi;
  readonly stressGrid: ReadonlyArray<StressScenarioResult>;
}

export interface BacktestPoolReport {
  readonly poolAddress: string;
  readonly source: "synthetic" | "replay";
  readonly days: number;
  readonly tickCount: number;
  readonly configs: ReadonlyArray<BacktestConfigReport>;
  readonly walkForward: WalkForwardBacktest | null;
  readonly bestConfig: string;
}
