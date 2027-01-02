import type { AgentProposalMode, EntryStrategyType } from "../types.js";
import type { EntrySizingMode, FeeDestination } from "./parse.js";

/** Jupiter Swap API V2 mode: off (default) or observational shadow A/B only. */
export type JupiterSwapV2Mode = "off" | "shadow";

/** Strategy, sizing, lifecycle, and analytics-gate configuration fields. */
export interface AppConfigStrategy {
  // ─── Jupiter Swap V2 groundwork (Issue #498 §2) ────────────────────────────
  /** `off` (default) | `shadow` (observational `/order` A/B + local verify,
   *  never signs/submits; live V2 execution is NOT enabled in this groundwork).
   *  Optional so standalone fixtures keep compiling; unknown values fall back
   *  to `off`. */
  readonly jupiterSwapV2Mode?: JupiterSwapV2Mode | undefined;
  /** HTTPS base URL for Swap V2 (`/order`, `/build`, `/execute`). Default
   *  `https://api.jup.ag/swap/v2`; non-HTTPS/malformed values fall back. */
  readonly jupiterSwapV2BaseUrl?: string | undefined;
  /** Hard total priority-fee cap in lamports for locally verified V2
   *  transactions (default 500000 = 0.0005 SOL). */
  readonly jupiterSwapV2MaxPriorityFeeLamports?: number | undefined;

  // ─── F1: Gas-aware rebalancing ──────────────────────────────────────────────
  /** Estimated SOL cost of a single rebalance tx (entry + close). */
  readonly rebalanceGasCostSol: number;
  /**
   * Paper/offline fixture SOL price (USD/SOL): deterministic paper
   * rent-lock/gas modeling when no live cycle price is available. Live
   * paths NEVER read this — live SOL valuation uses the dynamic cycle
   * price or fails closed (see `resolveCycleSolPriceUsd`).
   */
  readonly solPriceUsd: number;
  /** Skip REBALANCE when gas cost > daysOfFeesPaidAhead × position's 24h fees. */
  readonly gasAwareMinDaysOfFeesPaidAhead: number;

  // ─── F2: Volatility-adjusted range sizing ───────────────────────────────────
  /**
   * Scale-invariant high-volatility threshold in price basis points
   * (normalized: active-bin stddev in bins × binStep ≥ this value). Default
   * 500 bps (5%).
   */
  readonly volatilityExitPriceBps?: number | undefined;
  /** # snapshots to use for the volatility window. */
  readonly volatilityLookbackSnapshots: number;
  /** High-vol bin range width (bins each side). Wider = more breathing room. */
  readonly volatilityWideHalfWidthBins: number;

  // ─── Wave 9: Volatility-adaptive range width ──────────────────────────────
  /** Static baseline range half-width (bins each side). 0 = binStep-tiered default (25/20/15). */
  readonly entryRangeHalfWidthBins: number;
  /** Scale entry/rebalance range width by measured realized volatility. Default true (opt-out). */
  readonly volatilityAdaptiveRanges: boolean;
  /** Price-coverage floor for the range half-width (percent each side). 0 = off. */
  readonly minRangeHalfWidthPct: number;
  /** `[lvr-gate]` ENTER floor: measured daily fee yield must cover the
   *  concentrated band's continuous LVR at least this many times
   *  (Milionis et al.). `0` (default) disables the gate; >0 requires MEASURED
   *  (datapi) fees and a measured volatility series, else it fails open. */
  readonly minFeeToLvrRatio?: number | undefined;

  // ─── Paper-only Shadow Hedge & Net-After-Hedge Attribution ────────────────
  // Shadow-only simulation overlay: never places perp orders, never signs,
  // never touches live execution. Config load dies when enabled outside
  // PAPER_TRADING. Optional so standalone test fixtures keep compiling;
  // loadConfig always sets all fields.
  /** Master switch for the paper shadow-hedge attribution overlay. Default false. */
  readonly hedgeShadowEnabled?: boolean | undefined;
  /** Fraction of the LP's token-X quantity to short (default 1.0, [0,1]). */
  readonly hedgeShadowRatio?: number | undefined;
  /** Relative quantity drift band triggering a simulated rebalance (default 0.10). */
  readonly hedgeShadowRebalanceBandPct?: number | undefined;
  /** Funding APR percent; negative = drag (default -10 conservative, unless measured). */
  readonly hedgeShadowFundingAprPct?: number | undefined;
  /** Simulated fee per hedge order in bps (default 4). */
  readonly hedgeShadowFeeBps?: number | undefined;
  /** Simulated slippage per hedge order in bps (default 5). */
  readonly hedgeShadowSlippageBps?: number | undefined;
  /** Minimum traded notional for a rebalance in USD (default 5). */
  readonly hedgeShadowMinNotionalUsd?: number | undefined;
  /** Explicit hedgeable token-X mint allowlist. Empty = nothing hedgeable. */
  readonly hedgeShadowAllowlistMints?: ReadonlySet<string> | undefined;

  // ─── F3: Fee compounding / auto-reinvest ─────────────────────────────────────
  /** Master switch for auto-reinvest of accrued fees. */
  readonly autoCompoundFees: boolean;
  /** Minimum net fee (USD) required to trigger a compound cycle. */
  readonly minCompoundFeesUsd: number;
  /** Buffer (USD) added to the gas cost when evaluating compound worth-it. */
  readonly compoundGasBufferUsd: number;
  readonly feeDestination?: FeeDestination;

  // ─── F4: OOR recovery prediction ─────────────────────────────────────────────
  /** Wall-clock lookback window for mean-reversion history (ms). */
  readonly oorRecoveryLookbackMs?: number | undefined;
  /**
   * Effective cycles of bin history used to estimate mean-reversion:
   * derived from `oorRecoveryLookbackMs / SCAN_INTERVAL_MS` (max(2, ceil)).
   */
  readonly oorRecoveryLookbackCycles: number;
  /** Above this probability → skip REBALANCE, hold & wait. */
  readonly oorRecoveryHoldThreshold: number;
  /** Below this probability → REBALANCE regardless of cost. */
  readonly oorRecoveryForceRebalanceThreshold: number;

  // ─── F5: Multi-pool allocation ──────────────────────────────────────────────
  /** Max % of portfolio that any single pool can absorb. */
  readonly maxPerPoolAllocationPct: number;
  /** Hard cap on number of simultaneously open positions. Under the derived
   *  capital policy this is the safety CEILING the derived count is clamped
   *  to, not the count itself. */
  readonly maxOpenPositions: number;
  // ─── AX-CAP: derived capital policy ─────────────────────────────────────────
  /**
   * Master switch for the derived capital policy (default false = off). When
   * on, the per-cycle ticket, deployed ceiling, position count and minimum
   * ticket are derived from live equity and measured fixed overhead
   * (`engine/capital-policy.ts`) instead of the static count x flat-ticket
   * product. Every static constant survives as a clamp or safety ceiling.
   */
  readonly capitalPolicyEnabled?: boolean;
  /** Fraction of equity per position (e.g. 0.25 = 25%); 0/absent = policy off. */
  readonly capitalPerPositionPct?: number;
  /** Fraction of equity allowed deployed at once (e.g. 0.8); 0/absent = policy off. */
  readonly capitalDeployedPct?: number;
  /** Multiple of measured fixed entry overhead behind the derived ticket
   *  floor (default 5). A ticket below `overhead x multiple` is refused. */
  readonly capitalOverheadMultiple?: number;
  /** Entry-prep swap slippage/impact as a fraction of the ticket (default
   *  0.005), so the floor accounts for the proportional prep cost too. */
  readonly capitalPrepSlippagePct?: number;
  /** Normal-lane sub-cap on open positions (AX-I). 0 = unlimited (global
   *  cap only); launch/fallen-angel/hot-window lanes are unaffected. */
  readonly normalLaneMaxOpenPositions?: number;
  /**
   * Max simultaneous positions on a single pool (Wave 10). DLMM natively
   * supports many positions per pool (e.g. a tight+wide range pair); the
   * pool's aggregate exposure across all its positions stays bounded by
   * maxPerPoolAllocationPct. Default 2; set 1 for legacy single-position
   * behavior.
   */
  readonly maxPositionsPerPool: number;
  /**
   * Opt-in per-token open-position cap across DIFFERENT pools
   * (`MAX_POSITIONS_PER_TOKEN`). The same non-major token may back at most
   * this many open positions, so one token's failure mode cannot occupy
   * several slots through TOKEN/SOL bin-step variants or TOKEN/USDC.
   * 0 (default) disables the gate; SOL and `stablecoinMints` are exempt.
   * Never blocks EXIT or REBALANCE.
   */
  readonly maxPositionsPerToken?: number | undefined;
  /** Hard USD ceiling per conservative entry (default 500; see MAX_ENTRY_SIZE_USD). */
  readonly maxEntrySizeUsd: number;
  /** Fraction of wallet balance used by the conservative entry size (default
   *  0.5; see ENTRY_SIZE_WALLET_FRACTION). */
  readonly entrySizeWalletFraction?: number;
  /** Fraction of pool TVL used by the conservative entry size (default 0.005;
   *  see ENTRY_SIZE_TVL_FRACTION). */
  readonly entrySizeTvlFraction?: number;
  /** Fraction of measured active-band USD depth one entry may take (default
   *  0.15; 0 = off; see ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION). Applied only
   *  when measured bin depth is available. */
  readonly entrySizeActiveBinDepthFraction?: number;
  /** Entry sizing algorithm: "wallet-fraction" (legacy default) or
   *  "slot-aware" (equal-slot small-equity sizing that avoids starving later
   *  slots). Defaults to "wallet-fraction" for backward compatibility. */
  readonly entrySizingMode?: EntrySizingMode;
  /** Minimum entry size in USD (default $10). Micro-capital profiles lower
   *  this WITH the SOL floors below so tiny wallets can trade at all. */
  readonly entrySizeFloorUsd: number;
  /** AX-X min-ticket expectancy floor (default 0 = disabled). A finalized
   *  entry size that is positive but below this minimum is skipped with an
   *  audited [min-ticket] decision — sizes are never raised to meet it.
   *  On-chain taxonomy: sub-$10 PF 0.58, $10–25 PF 0.77, $25–100 PF 1.03. */
  readonly minEntrySizeUsd?: number;
  /** Dynamic min-ticket floor as a fraction of current portfolio equity
   *  (default 0 = off). Effective minimum is max(MIN_ENTRY_SIZE_USD,
   *  MIN_ENTRY_SIZE_PCT × equity, dust floor), so sizing follows fund growth
   *  instead of a static dollar ticket. */
  readonly minEntrySizePct?: number;
  /** Dynamic entry-size ceiling as a fraction of current portfolio equity
   *  (default 0 = off), applied globally to every ENTER lane (normal, launch,
   *  hot-window, fallen-angel). Every finalized ENTER is capped
   *  at equity × MAX_ENTRY_SIZE_PCT; conservative sizing additionally uses
   *  min(MAX_ENTRY_SIZE_USD, that value), while lane maxima still apply. */
  readonly maxEntrySizePct?: number;
  /** AX-X exit-impact probe master switch (default true). Hot-window and
   *  runner/launch ENTERs quote a Jupiter sell of the worst-case exit leg;
   *  a quote failure/unpriceable leg proceeds fail-open. */
  readonly exitImpactEnabled?: boolean;
  /** Opt-in normal-lane exit-impact probe (default false): also quote-probe
   *  thin normal-lane alt pools. Hot-window/runner lanes are always probed. */
  readonly exitImpactNormalLaneEnabled?: boolean;
  /** Opt-in shadow exit-impact ladder (default false): fire-and-forget quotes
   *  at fixed $100/$250/$500/$1000 sizes on ENTER observations. Strictly
   *  measurement; never feeds a gate. Budgeted per cycle and spaced. */
  readonly exitImpactLadderShadowEnabled?: boolean;
  /** AX-X exit-impact ceiling as a fraction (default 0.05). A quoted sell
   *  impact strictly above this skips the entry with an audited
   *  [exit-impact] decision (capacity-style skip, no backoff). */
  readonly exitImpactMaxPct?: number;
  /** Opt-in Net-EV entry scorer gate (default false). When enabled, every
   *  finalized ENTER is scored in USD:
   *  netEvUsd = expectedFeeCaptureUsd − expectedIlUsd − measuredRoundTripCostUsd,
   *  rejecting when netEvUsd < NET_EV_MIN_USD or the fee/cost ratio <
   *  NET_EV_MIN_FEE_TO_COST_RATIO; fails closed (`unknown-ev`) when fees or
   *  costs are unmeasured. Shipped off for paper A/B first. */
  readonly netEvEntryGateEnabled?: boolean;
  /** Minimum net EV (USD) the opt-in Net-EV entry scorer requires. */
  readonly netEvMinUsd?: number;
  /** Minimum expectedFeeCaptureUsd / measuredRoundTripCostUsd ratio the
   *  opt-in Net-EV entry scorer requires. */
  readonly netEvMinFeeToCostRatio?: number;
  /** Hold hours (1..4) the Net-EV scorer prices fee capture and IL over. */
  readonly netEvHoldHours?: number;
  /** SOL entry floor in lamports (default 180_000_000 = 0.18 SOL).
   *  AX-DERIVE: an absolute FLOOR only — the live reserve is derived each cycle
   *  from the measured entry overhead (see `engine/derived-money-path.ts`). */
  readonly solMinEntryLamports?: number;
  /** SOL kept unspendable as gas reserve, in lamports (default 20_000_000).
   *  AX-DERIVE: an absolute FLOOR only — the live reserve is derived each cycle
   *  from measured transaction fees. */
  readonly solGasReserveLamports?: number;
  /** wSOL-wrap buffer in lamports (default 50_000_000). */
  readonly solWrapBufferLamports?: number;
  /** Expected-profit gate allowance in USD (default 0).
   *  AX-DERIVE: the gate's minimum net is one modeled round trip on the
   *  candidate ticket; this value is an absolute FLOOR that can only RAISE it.
   *  Negative values no longer loosen the gate (the derived round trip always
   *  binds above them) and are clamped to 0 at parse time. */
  readonly expectedProfitMinNetUsd?: number;
  /** Holding period (ms) the expected-profit ENTER gate prices fees over.
   *  0 (default) = legacy planned-reshape proxy max(minYieldExitAgeMs,
   *  minRebalanceIntervalMs). Set >0 to price at a MEASURED hold — realized
   *  median holds run ~0.9h when age-free exits (TA/trailing) dominate, so
   *  the proxy admits pools whose fees never accrue before the exit fires. */
  readonly expectedProfitHoldingMs?: number;
  /** Conservative cold-start time-in-range prior (fraction, default 0.65,
   *  strictly < 1): used by the expected-profit gate when bin history has
   *  fewer than the minimum empirical samples. */
  readonly expectedProfitColdStartInRangePct?: number;

  // ─── F6: Paper-trading validation period ────────────────────────────────────
  /** Require N days of paper trading before allowing live ENTER. */
  readonly paperValidationMinDays: number;
  /** Hard-block live ENTER if validation not met (vs warn only). */
  readonly paperValidationEnforce: boolean;

  // ─── F7: Pool cooldown after failed exits ───────────────────────────────────
  readonly oorCooldownMs: number;
  readonly repeatOorCooldownMs: number;
  readonly maxOorCooldownExits: number;
  /**
   * Same-pool re-entry churn throttle (MIN_REENTRY_COOLDOWN_MS). Floors EVERY
   * exit cooldown at this duration (and arms it on exits with no
   * trigger-specific arm), so an exited pool is not re-admitted for at least
   * this long regardless of exit type. Fixes the pathological churn class
   * found in live forensics (2026-08): the pre-existing cooldown armed only for
   * OOR/low-yield exits, so trailing-stop/rotation/TP/yield-regression exits
   * armed NOTHING and a hot pool could exit and re-admit the same pool every
   * ~10 min (one pool: 221 round-trips / 2 days, −$163 of pure swap/spread
   * cost drag at ~50% win rate). A 2h throttle blocks ~90% of the observed
   * re-entries. OOR/low-yield/loss-cap trigger durations are floored at this
   * value and keep the longer of the two. 0 disables. Default 7 200 000 (2 h).
   */
  readonly minReentryCooldownMs: number;
  /**
   * Win-aware re-entry cooldown (`WIN_REENTRY_COOLDOWN_MS`, default 300 000 =
   * 5 min): cooldown used instead of `MIN_REENTRY_COOLDOWN_MS` when an exit is
   * a VERIFIED profitable win (realized net PnL >= `winReentryMinNetUsd` on a
   * win-eligible exit tag: `ta-exhaustion`, `tp-target`, `trailing-stop`,
   * `ta-profit-lock`, profitable `volatility`). Capped at
   * `min(winReentryCooldownMs, minReentryCooldownMs)`; unknown/loss PnL and
   * loss-cap/OOR/low-yield exits keep the full floor/trigger cooldown. 0 = no
   * cooldown for verified wins.
   */
  readonly winReentryCooldownMs?: number;
  /**
   * Minimum realized net PnL (USD) required to qualify as a profitable win for
   * `WIN_REENTRY_COOLDOWN_MS` and TP re-arm (`WIN_REENTRY_MIN_NET_USD`,
   * default 0.05; 0 = any non-negative close).
   */
  readonly winReentryMinNetUsd?: number;
  /**
   * Pool cooldown after a loss-cap exit (`LOSS_CAP_COOLDOWN_MS`, default
   * 12 h) — the hard capital-protection stop closing a position at its
   * configured loss fraction. A loss-cap exit means the pool's entry thesis
   * failed, so re-entry waits this long instead of the 2 h churn throttle.
   * 0 disables it (the generic `minReentryCooldownMs` buffer governs).
   */
  readonly lossCapCooldownMs?: number;
  /**
   * Pool cooldown after ANY exit that closed at a mark loss of at least
   * `heavyLossCooldownPct` of its deposit (`HEAVY_LOSS_COOLDOWN_MS`, default
   * 0 = off). Merges with the trigger-derived cooldown by max horizon, so a
   * heavy-loss exit that also armed OOR/low-yield/loss-cap keeps the longer
   * of the two. Field basis (2026-12-24 ledger, 178 priced closes): the next
   * close on a pool after a losing close of ≥3% was net −$19.88 over 15
   * closes against +$1.19 of foregone winners; +$6.69 incremental over the
   * current cooldown rules.
   */
  readonly heavyLossCooldownMs?: number;
  /**
   * Mark-loss threshold for the heavy-loss cooldown, as a fraction of the
   * position's deposit (mark PnL = current value + claimed fees + rewards −
   * deposited; the same identity the position loss cap uses). Default 0.03;
   * 0 disables the threshold check.
   */
  readonly heavyLossCooldownPct?: number;

  // ─── Fee-density-driven low-yield exit cooldowns ────────────────────────────
  /**
   * Scale the low-yield exit cooldown by measured fee density (datapi
   * `fees24hUsd / tvlUsd` only): high-fee-density pools re-enter sooner,
   * thin pools stay cooled down for the full static `oorCooldownMs`.
   * Off (or density unavailable) → static legacy behavior. Default true.
   */
  readonly feeDensityCooldowns: boolean;
  /** Cooldown floor for fee-density-scaled low-yield exits (the duration a
   *  high-fee-density pool cools down for). Must be below `oorCooldownMs`;
   *  an inverted relationship (min >= static) would swap the settings'
   *  meanings, so the loader warns and clamps the floor to just under the
   *  static value (`oorCooldownMs - 1`, floored at 0) — `OOR_COOLDOWN_MS`
   *  itself is never adjusted. Default 3600000 (1 h). */
  readonly feeDensityCooldownMinMs: number;
  /** Fee density (fees/TVL per day) at/above which the low-yield cooldown
   *  hits `feeDensityCooldownMinMs`. Default 0.005 (0.5 %/day). */
  readonly feeDensityHighPct: number;
  /** Fee density (fees/TVL per day) at/below which the low-yield cooldown
   *  stays at the static `oorCooldownMs`. Must be < `feeDensityHighPct`;
   *  an inverted band falls back to defaults for both. Default 0.0005. */
  readonly feeDensityLowPct: number;

  // ─── External harness proposals (CLI/MCP queue) ──────────────────────
  /** Port for the local read-only HTTP status API. 0 = disabled. Default 0. */
  readonly agentHttpPort: number;
  /**
   * Proposal mode. Default "autonomous".
   * - `autonomous` — deterministic chain alone; queued proposals never applied.
   * - `supervised` — ENTER/REBALANCE require a human-approved queued proposal
   *   (`prism approve`); deterministic EXIT remains free.
   */
  readonly agentProposalMode: AgentProposalMode;
  /** Max non-expired pending/approved proposals retained in the DB queue. Default 50. */
  readonly agentProposalMaxQueueSize: number;
  /** How long a proposal stays valid for approval/application. Default 1800000 ms (30 min — a human approval loop needs longer than the old sync advisor's 5 min). */
  readonly agentProposalStaleMs: number;
  /** Max position size as percentage of portfolio a proposal may request. Default 0.4. */
  readonly agentProposalMaxPositionSizePct: number;
  /** Minimum confidence for an agent proposal. Default 0.65. */
  readonly agentProposalMinConfidence: number;

  // ─── Threshold evolution ─────────────────────────────────────────────
  /** How many closed positions between evolution rounds. Default 5. */
  readonly evolutionInterval: number;
  /** Max percentage change per evolution round. Default 0.20. */
  readonly evolutionMaxChangePct: number;

  // ─── Darwinian signal weighting ─────────────────────────────────────
  readonly signalWeightWindowDays: number;
  readonly signalWeightMinOutcomes: number;
  readonly signalWeightBoostFactor: number;
  readonly signalWeightDecayFactor: number;
  readonly signalWeightFloor: number;
  readonly signalWeightCeiling: number;
  readonly weightedEntryScoreThreshold: number;
  // Auto-swap USDC into missing pool tokens before live ENTER
  readonly autoSwapEntry: boolean;
  /**
   * Hard pre-entry abort when the funded range would initialize one or more
   * new DLMM bin-array accounts (`ENTRY_ABORT_NEW_BIN_ARRAY_RENT`, default
   * true). Bin-array rent is paid by the entry that first covers a 70-bin
   * chunk and is never refunded when the position closes, so a confirmed new
   * array (~0.0714 SOL each) is refused before the position transaction is
   * built/signed. EXIT/reclaim paths are never gated. A read that cannot
   * confirm the accounts fails open.
   */
  readonly entryAbortNewBinArrayRent?: boolean | undefined;
  /**
   * DLMM deposit distribution for position creation (ENTRY_STRATEGY_TYPE).
   * `spot` (default) | `curve` | `bidask` | `auto` (`auto` resolves per pool
   * from recent volatility/trend metrics in the decision loop).
   */
  readonly entryStrategyType: EntryStrategyType;
  /** Deposit distribution for LAUNCH-lane entries only
   *  (LAUNCH_ENTRY_STRATEGY_TYPE). Unset/invalid follows the global
   *  `entryStrategyType` — lanes share one shape unless explicitly split. */
  readonly launchEntryStrategyType?: EntryStrategyType | undefined;

  /** Rolling realized-PnL loss halt master switch. When true, the engine
   *  computes the trailing realized PnL over the last `realizedPnLHaltWindow`
   *  closed positions once per cycle; if it nets below
   *  `realizedPnLHaltThresholdUsd`, every new-capital ENTER across ALL lanes is
   *  rejected at the risk gate until the strategy nets back up (EXIT/REBALANCE
   *  stay free). The anti-bleed breaker for high-frequency churn lanes that
   *  burn swap/spread cost + IL faster than fee capture. Default false (opt-in,
   *  paper-first). */
  readonly realizedPnLHaltEnabled?: boolean;
  /** Number of most-recent closed positions whose realized PnL is summed for
   *  the rolling halt window. Default 100, min 1. */
  readonly realizedPnLHaltWindow?: number;
  /** USD threshold below which the rolling realized-PnL sum trips the halt.
   *  Default -20. */
  readonly realizedPnLHaltThresholdUsd?: number;
  /** SOL-denominated halt threshold (AX-R). When < 0, the rolling halt sums
   *  `realizedPnlSol` over the window and compares against this SOL value
   *  INSTEAD of the USD sum (SOL beta never trips/clears a SOL halt). 0
   *  (default) = disabled; the USD path above is unchanged. */
  readonly realizedPnLHaltThresholdSol?: number;
  /** Pool-local realized-PnL kill switch. When enabled, a pool whose latest
   * N known closes net below the threshold is kept out of new ENTERs for the
   * configured cooldown. Existing positions remain eligible for EXIT and
   * REBALANCE. Default false (opt-in). */
  readonly poolPnlKillSwitchEnabled?: boolean;
  readonly poolPnlKillSwitchMinClosedPositions?: number;
  readonly poolPnlKillSwitchThresholdUsd?: number;
  readonly poolPnlKillSwitchCooldownMs?: number;
  /** AX-X per-pool consecutive-loss breaker: trip the same persisted pool
   *  cooldown after this many consecutive material PRICED losing closes on one
   *  pool (NULL realized excluded, a priced non-loss resets the streak,
   *  immaterial scratch losses are skipped without counting or breaking).
   *  Default 2 = armed; 0 = off; independent of poolPnlKillSwitchEnabled. */
  readonly poolPnlKillSwitchMaxConsecLosses?: number;
  /** Absolute loss materiality floor (USD) for the consecutive-loss breaker.
   *  Default 0.50; 0 disables this leg. */
  readonly poolPnlKillSwitchMinLossUsd?: number;
  /** Percentage-of-deposit materiality floor (0–1) for the consecutive-loss
   *  breaker. Default 0.01 (1%); 0 disables this leg. Both floors 0 restores
   *  counting every negative close. */
  readonly poolPnlKillSwitchMinLossPct?: number;
  /** Cooldown for a consecutive-loss trip (default: reuses
   *  POOL_PNL_KILL_SWITCH_COOLDOWN_MS). The arm horizon is capped at the
   *  newest material close + cooldown so stale historical closes cannot
   *  retroactively ban the pool. */
  readonly poolPnlKillSwitchConsecCooldownMs?: number;
  /**
   * Pool realized-loss memory ENTER gate (PRIS-18 ledger proposal 2,
   * `POOL_LOSS_MEMORY_GATE_ENABLED`, default false = off). Refuses an ENTER on
   * a pool that has ANY prior PRICED losing close, persisting past the
   * existing 48h cooldown. NULL realized never counts as a loss.
   */
  readonly poolLossMemoryGateEnabled?: boolean | undefined;
  /**
   * UTC session ENTER gate (PRIS-18 ledger proposal 1,
   * `ENTRY_UTC_SESSION_GATE_ENABLED`, default false = off). Refuses new ENTERs
   * opened inside the UTC hour window [start, end); default window is
   * 00:00-08:00 UTC (63 ledger closes net -$32.77 vs +$11.45 outside).
   */
  readonly entryUtcSessionGateEnabled?: boolean | undefined;
  /** UTC session window start hour [0,23] (default 0; window crosses midnight
   *  when start > end, and 0/8 blocks 00:00-08:00 UTC). */
  readonly entryUtcSessionStartHour?: number | undefined;
  /** UTC session window end hour [0,24] (default 8; end 24 runs to midnight). */
  readonly entryUtcSessionEndHour?: number | undefined;
  /**
   * Loss-cap ordering guard (PRIS-18 ledger proposal 3,
   * `EXIT_LOSS_CAP_ORDER_GUARD_ENABLED`, default true = on). When on, a
   * position breaching the position-loss cap exits through the cap branch
   * BEFORE the drift-volatility branch in Phase 2.
   */
  readonly exitLossCapOrderGuardEnabled?: boolean | undefined;

  /** Master switch for periodic LM farm reward claims (Wave 8). Default true;
   *  scoring stays farm-aware regardless — this only gates on-chain claims. */
  readonly farmRewardsEnabled: boolean;
  /** Reclaim rent from empty SPL/Token-2022 ATAs on live cycles (no-op in paper mode). Default true. */
  readonly ataRentReclaimEnabled?: boolean;
  /**
   * Opt-in sub-dust burn-then-close sweep (default false). Only mints with
   * Prism bot provenance, a verified live valuation at or under BOTH the
   * 0.0005 SOL and $0.03 ceilings, a non-major mint, classic-SPL or
   * explicitly-safe Token-2022 extensions, and no open position / active
   * settlement / non-terminal fee-conversion reference can ever be burned.
   */
  readonly ataRentReclaimDustBurnEnabled?: boolean;
  /** Per-cycle cap on dust burn+close transactions (default 3, clamp 1-12). */
  readonly ataRentReclaimDustBurnMaxPerCycle?: number;

  /** Adopt wallet positions opened outside Prism (manual UI trades) into
   *  tracking on ANY pool during reconcile, not only scan-set pools.
   *  Default true; false restores scan-only adoption (unwatched external
   *  positions are skipped with a one-time warning). Optional so standalone
   *  fixtures that omit it keep compiling; absent = adopt. */
  readonly reconcileAdoptExternalPositions?: boolean;

  /** TX-history backfill master switch (default false). When on (live only),
   *  a periodic sweep replays wallet signatures to recover DLMM positions that
   *  opened AND closed between reconciles (or during downtime) as closed rows
   *  with NULL realized PnL. Optional so standalone fixtures keep compiling. */
  readonly txHistoryReconcileEnabled?: boolean;
  /** Backfill lookback window in days (default 30). */
  readonly txHistoryLookbackDays?: number;
  /** Minimum interval between backfill sweeps in ms (default 3600000). */
  readonly txHistoryIntervalMs?: number;
  /** Signature cap per sweep (default 5000); a capped sweep never advances
   *  the watermark. */
  readonly txHistoryMaxSigsPerSweep?: number;
  /** Dedicated TX-history RPC primary URL(s), comma-separated. Empty/unset
   *  resolves to the adapter's `solanaRpcUrl`. Kept separate so keyless
   *  history sweeps (getSignaturesForAddress/getTransaction) do not share
   *  the adapter's quota with wallet-holding reads. */
  readonly txHistoryRpcUrl?: string;
  /** Dedicated TX-history RPC fallback URL(s), comma-separated. Empty/unset
   *  resolves to the adapter's `solanaRpcFallbackUrl`. */
  readonly txHistoryRpcFallbackUrl?: string;
  /** Minimum interval between TX-history JSON-RPC requests in ms (default
   *  250, 0 disables). Purely tx-history; the adapter's RPC pacing is
   *  unchanged. */
  readonly txHistoryRpcMinIntervalMs?: number;

  // ─── Proactive alerts (Wave 5 + local-first direct sinks) ─────────────────
  /** Master switch for proactive alerts. Default true. Cloud delivery requires
   *  registration; direct local-first sinks deliver when configured in `.env`. */
  readonly alertsEnabled: boolean;
  /** Per-rule (type+pool) cooldown between pushed alerts. Default 120. */
  readonly alertCooldownMinutes: number;
  /** USD step between cumulative-fee milestone alerts. Default 10. */
  readonly alertFeeMilestoneUsd: number;
  /** Minimum severity pushed to direct local sinks (`ALERT_MIN_SEVERITY`,
   *  default `info`). Cloud relay is unaffected. */
  readonly alertMinSeverity?: "info" | "warning" | "critical";
  /** Telegram Bot API token (`TELEGRAM_BOT_TOKEN`, env-only secret). Empty = no Telegram sink. */
  readonly telegramBotToken?: string;
  /** Telegram chat id (`TELEGRAM_CHAT_ID`, env-only). Required with the bot token. */
  readonly telegramChatId?: string;
  /** Discord incoming webhook URL (`ALERT_DISCORD_WEBHOOK_URL`, env-only secret). */
  readonly alertDiscordWebhookUrl?: string;
  /** Slack incoming webhook URL (`ALERT_SLACK_WEBHOOK_URL`, env-only secret). */
  readonly alertSlackWebhookUrl?: string;
  /** Generic JSON webhook / ntfy.sh URL (`ALERT_WEBHOOK_URL`, env-only secret). */
  readonly alertWebhookUrl?: string;
  /** Optional Bearer token for the generic webhook (`ALERT_WEBHOOK_TOKEN`, env-only secret). */
  readonly alertWebhookToken?: string;
  readonly copySignalsEnabled?: boolean;
  readonly copySignalsEndpoint?: string;
  /** Bearer token for the copy-feed server (`prism copy-feed` refuses to serve without one). */
  readonly copySignalsToken?: string;
  readonly copySignalWallets?: ReadonlyArray<string>;
  readonly copySignalsStaleMs?: number;
  readonly copySignalsMaxBoost?: number;
  /** Pinned Ed25519 public key(s) (normalized SPKI PEM) accepted for signed copy-signal v2 envelopes. Env-only trust anchor, redacted in config output. Empty = v2 rejected fail-closed (cap zero), never trusted. */
  readonly copySignalsV2Pubkeys?: ReadonlyArray<string>;
  /** Expected copy-signal v2 feedId. Required for live v2 verification; empty = v2 rejected fail-closed. */
  readonly copySignalsV2FeedId?: string;
  /** Blizz API key for the opt-in wallet-quality overlay (env-only secret; `BLIZZ_API_KEY`). Empty = overlay inert. */
  readonly blizzApiKey?: string;
  /** Blizz API base URL (`BLIZZ_API_URL`, env-only). Default `https://blizz.id/api/v1`. */
  readonly blizzApiUrl?: string;
  /** Master switch for the Blizz wallet-quality overlay on the copy-signal boost (`BLIZZ_WALLET_ASSESS_ENABLED`, default false). Advisory/fail-open only: a `do_not_copy` verdict removes at most the bounded ≤0.05 boost. */
  readonly blizzWalletAssessEnabled?: boolean;
  /** Blizz assessment lookback window in days (`BLIZZ_WALLET_ASSESS_PERIOD_DAYS`, default 14; valid 7|14|30). */
  readonly blizzWalletAssessPeriodDays?: number;

  // ─── Fallen-angel mode (Wave 19) ───────────────────────────────────────────
  // Optional so standalone test fixtures that omit new fields keep compiling;
  // loadConfig always sets all of them. Guard contract: `fallenAngelEnabled ===
  // true` activates the mode (absent/undefined = safe off).
  /** Master switch for fallen-angel mode (mean-reversion on distressed but
   *  clean tokens): any-TVL discovery + RugCheck security + GeckoTerminal
   *  drawdown gate + spot TP-ladder / invalidation-stop lifecycle. Default
   *  false — the whole pipeline is inert unless explicitly opted in. */
  readonly fallenAngelEnabled?: boolean;
  /** Floor (USD) for fallen-angel discovery. Default 50k — normally far below
   *  the standard DISCOVERY_MIN_TVL_USD so under-adopted fallen tokens are
   *  reachable; set 0 for truly any TVL. */
  readonly fallenAngelMinTvlUsd: number;
  /** Token must be down at LEAST this much from its GeckoTerminal window ATH
   *  to qualify (0..1 fraction, default 0.6 = down 60%). */
  readonly fallenAngelMinDrawdownPct?: number;
  /** Token must be down AT MOST this much from its ATH (0..1 default 0.95) —
   *  deeper than this is a dead/abandoned token, not a fallen angel. */
  readonly fallenAngelMaxDrawdownPct?: number;
  /** Minimum daily-return stddev (default 0.02) — below this the OHLCV series
   *  is too dead to mean-revert. */
  readonly fallenAngelVolBaselineMin?: number;
  /** Maximum daily-return stddev (default 0.35) — above this is a lunatic
   *  token, not an oversold gem. */
  readonly fallenAngelVolBaselineMax?: number;
  /** Maximum RugCheck score_normalised (0..100 RISK index — higher = riskier:
   *  SOL≈1, BONK≈7, a dangerous LP-unlocked token ≈56, mint-authority-enabled
   *  ≈71; verified live 2026-08-05) for a fallen-angel token. Default 60.
   *  The hard security gate is the `risks[].level === "danger"` check; this is
   *  the secondary floor. Fail-closed: a missing/unknown score rejects. */
  readonly fallenAngelMaxRugcheckScore?: number;
  /** Minimum RugCheck holder count (default 300) — a token with no real
   *  holder base can't be an angel. */
  readonly fallenAngelMinHolders?: number;
  /** Maximum top-10 holder concentration (0..1 default 0.5) per RugCheck
   *  topHolders; missing concentration data fails open (skip). */
  readonly fallenAngelMaxTop10HolderPct?: number;
  /** TP-ladder take-profit targets as fractions ABOVE entry (e.g. "0.15,0.30,0.50"
   *  = +15%, +30%, +50%). Default "0.15,0.30,0.50". */
  readonly fallenAngelTpRungs?: ReadonlyArray<number>;
  /** Fraction of the position to scale out at each rung (must sum ≤ 1).
   *  Default "0.4,0.3,0.3" = 40%/30%/30%. Excess over 1 is renormalized. */
  readonly fallenAngelTpFractions?: ReadonlyArray<number>;
  /** Invalidation-stop: EXIT at confidence 1 when price falls below
   *  entry × (1 − pct). Default 0.25 (= cut at −25%). */
  readonly fallenAngelInvalidationStopPct?: number;
  /** Max simultaneous fallen-angel positions portfolio-wide. Default 2 — the
   *  mode is concentrated in nature; the standard MAX_OPEN_POSITIONS cap still
   *  applies on top of this. */
  readonly fallenAngelMaxPositions?: number;
  /** True when a Tier 0 `prism.toml` (or preset) is active for this load. Set
   *  only when true so legacy configs stay byte-identical; gates the measured
   *  Tier 1 runtime derivations (T1-13/T1-14/T1-15). */
  readonly tier0Active?: boolean;
  /** Operator `risk.max_loss_pct` envelope when explicitly set (T1-11/T1-14). */
  readonly maxLossPct?: number;
  /** True when `TRAILING_STOP_PCT` was pinned in an explicit layer — an
   *  explicit operator override always wins over T1-14. */
  readonly trailingStopPctExplicit?: boolean;
  /** True when `EXIT_IMPACT_MAX_PCT` was pinned in an explicit layer — an
   *  explicit operator override always wins over T1-13. */
  readonly exitImpactMaxPctExplicit?: boolean;
}
