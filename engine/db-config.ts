import { Database } from "bun:sqlite";
import fs from "fs";
import { createLogger } from "./logger.js";
import { setupCustomSQLite } from "./db.js";
import { isValidSolanaPublicKey } from "./solana-public-key.js";
import { INTENTIONAL_EMPTY_KEYS } from "./config-toml.js";
import type { AppConfig } from "./config/types.js";
import {
  defaultSystemOneModelForProvider,
  normalizeSystemOneProvider,
} from "./config/advisory-settings.js";
import {
  EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
  EVM_LIVE_HARD_MAX_SIZE_USD,
} from "./venues/evm-live-guardrails.js";

/**
 * DB-backed config sidecar (env > DB > defaults).
 *
 * The engine's `ConfigService.loadConfig` remains the env-driven source of
 * truth (all compiled-in defaults + env vars). This module adds an OPTIONAL
 * SQLite override layer under it: keys stored in the `metadata` table as
 * `config.<ENV_KEY>` win over the compiled-in default, and a real env var
 * always wins over both.
 *
 * Precedence per key, most-specific first:
 *   1. env var (process.env / .env)          — wins always when SET
 *   2. DB row `config.<ENV_KEY>`             — wins when the env var is UNSET
 *   3. compiled-in default in loadConfig     — baseline
 *
 * Effect timing: the engine loads config ONCE at startup (ConfigLive), so a
 * DB override takes effect on the NEXT engine start — `prism config set`
 * prints this hint. Hot-reload of the running program is deliberately NOT
 * supported: `config` is captured by reference throughout the scan loop, and
 * silently mutating it mid-cycle would make sizing/risk decisions
 * non-deterministic.
 *
 * Design rules (locked user decision #1):
 * - Only an explicit allowlist (`DB_CONFIG_KEYS`) is overridable. Secrets,
 *   wallet keys, RPC URLs, paths and channel names are NOT in it — a DB row
 *   can never inject credentials or redirect network traffic.
 * - Fail-open: a missing/unreadable DB (fresh install, first run, corrupt
 *   file, missing metadata table) leaves env/defaults untouched. One warning
 *   per malformed row, never a crash.
 * - Test mode never touches the DB (loadConfig skips this layer when
 *   NODE_ENV=test or VITEST=true), so the ~960 test fixtures stay
 *   deterministic and network/DB-free.
 * - Values are typed by `kind` and clamped to the same bounds the env loader
 *   uses, so a hand-edited DB row cannot smuggle an out-of-band number.
 */

const logger = createLogger("db-config");

/** Prefix for DB-backed config rows in the `metadata` table. */
export const DB_CONFIG_PREFIX = "config.";

export const dbConfigKey = (envKey: string): string => `${DB_CONFIG_PREFIX}${envKey}`;

type DbConfigKind = "boolean" | "number" | "string" | "enum" | "pubkey-list";

export interface DbConfigSpec {
  /** The env-style key the user sets, e.g. "MIN_POOL_TVL_USD". */
  readonly envKey: string;
  /** CLI-facing alias of envKey (populated on DB_CONFIG_KEYS entries). */
  readonly name?: string;
  readonly kind: DbConfigKind;
  /** Allowed literals for kind "enum"; values outside this set are rejected. */
  readonly values?: ReadonlyArray<string>;
  /**
   * AppConfig field this override lands on. Typed as string so specs can
   * reference fields introduced by newer feature branches (market-scan etc.)
   * while this module compiles against older bases; applyDbConfigOverrides
   * narrows at runtime via the kind parse and guards the name against
   * FORWARD_REFERENCE_FIELDS. A typo fails loudly: the row is skipped with
   * a warning and the key is invisible to `prism config list`.
   */
  readonly field: string;
  readonly min?: number;
  readonly max?: number;
  /** Reject a negative value instead of clamping it to `min` (0 = unlimited). */
  readonly rejectNegative?: boolean;
  /**
   * Normalize to an integer the way the env loader does (`Math.ceil`) after
   * clamping, so a DB row resolves to the SAME runtime value its env form
   * would (e.g. `POSITION_LOSS_CAP_CONFIRM_POLLS=2.7` → 3 in both layers).
   */
  readonly integer?: boolean;
  /** Fallback used only by the bin-step range cross-check (env > DB > default). */
  readonly default?: number;
}

/**
 * The allowlist of DB-overridable keys. Deliberately small and conservative:
 * strategy/risk knobs a user might want persistent without touching .env.
 * New fallen-angel keys join here when the gate config lands (Wave C).
 */
const DB_CONFIG_KEY_DEFS: ReadonlyArray<DbConfigSpec> = [
  { envKey: "MIN_POOL_TVL_USD", kind: "number", field: "minPoolTvlUsd", min: 0 },
  { envKey: "MIN_FEE_IL_RATIO", kind: "number", field: "minFeeIlRatio", min: 0 },
  // [lvr-gate] fee-to-LVR hurdle: 0 disables; bounded to the same 0..20 range
  // the env loader clamps to.
  { envKey: "MIN_FEE_TO_LVR_RATIO", kind: "number", field: "minFeeToLvrRatio", min: 0, max: 20 },
  { envKey: "TVL_DROP_EXIT_PCT", kind: "number", field: "tvlDropExitPct", min: 0, max: 1 },
  { envKey: "VOLUME_AUTH_THRESHOLD", kind: "number", field: "volumeAuthThreshold", min: 0, max: 1 },
  { envKey: "MIN_BIN_UTILIZATION", kind: "number", field: "minBinUtilization", min: 0, max: 1 },
  { envKey: "CONFIDENCE_THRESHOLD", kind: "number", field: "confidenceThreshold", min: 0, max: 1 },
  { envKey: "STOP_LOSS_PCT", kind: "number", field: "stopLossPct", min: 0, max: 1 },
  { envKey: "TRAILING_STOP_PCT", kind: "number", field: "trailingStopPct", min: 0, max: 1 },
  {
    envKey: "TRAILING_TP_ACTIVATION_PCT",
    kind: "number",
    field: "trailingTpActivationPct",
    min: 0,
    max: 5,
  },
  { envKey: "TRAILING_TP_DROP_PCT", kind: "number", field: "trailingTpDropPct", min: 0, max: 2 },
  {
    envKey: "THESIS_BREAK_MCAP_DROP_PCT",
    kind: "number",
    field: "thesisBreakMcapDropPct",
    min: 0,
    max: 0.95,
  },
  {
    envKey: "THESIS_BREAK_MIN_HOLD_MIN",
    kind: "number",
    field: "thesisBreakMinHoldMin",
    min: 0,
    max: 1440,
  },
  { envKey: "PAPER_PORTFOLIO_USD", kind: "number", field: "paperPortfolioUsd", min: 1 },
  { envKey: "MAX_OPEN_POSITIONS", kind: "number", field: "maxOpenPositions", min: 1 },
  { envKey: "MAX_POSITIONS_PER_POOL", kind: "number", field: "maxPositionsPerPool", min: 1 },
  {
    envKey: "MAX_POSITIONS_PER_TOKEN",
    kind: "number",
    field: "maxPositionsPerToken",
    min: 0,
    max: 50,
    default: 0,
  },
  {
    envKey: "MAX_ENTRY_SIZE_PCT",
    kind: "number",
    field: "maxEntrySizePct",
    min: 0,
    max: 1,
    default: 0.05,
  },
  {
    envKey: "MAX_ENTRY_SIZE_USD",
    kind: "number",
    field: "maxEntrySizeUsd",
    min: 10,
    default: 10_000,
  },
  { envKey: "CAPITAL_POLICY_ENABLED", kind: "boolean", field: "capitalPolicyEnabled" },
  {
    envKey: "CAPITAL_PER_POSITION_PCT",
    kind: "number",
    field: "capitalPerPositionPct",
    min: 0,
    max: 1,
    default: 0,
  },
  {
    envKey: "CAPITAL_DEPLOYED_PCT",
    kind: "number",
    field: "capitalDeployedPct",
    min: 0,
    max: 1,
    default: 0,
  },
  {
    envKey: "CAPITAL_OVERHEAD_MULTIPLE",
    kind: "number",
    field: "capitalOverheadMultiple",
    min: 1,
    max: 100,
    default: 2,
  },
  {
    envKey: "CAPITAL_PREP_SLIPPAGE_PCT",
    kind: "number",
    field: "capitalPrepSlippagePct",
    min: 0,
    max: 0.5,
    default: 0.005,
  },
  {
    envKey: "ENTRY_SIZE_WALLET_FRACTION",
    kind: "number",
    field: "entrySizeWalletFraction",
    min: 0.01,
    max: 1,
    default: 0.5,
  },
  {
    envKey: "ENTRY_SIZE_TVL_FRACTION",
    kind: "number",
    field: "entrySizeTvlFraction",
    min: 0.0001,
    max: 0.1,
    default: 0.005,
  },
  {
    envKey: "ENTRY_SIZE_ACTIVE_BIN_DEPTH_FRACTION",
    kind: "number",
    field: "entrySizeActiveBinDepthFraction",
    min: 0,
    max: 1,
    default: 0.15,
  },
  {
    envKey: "ENTRY_SIZE_FLOOR_USD",
    kind: "number",
    field: "entrySizeFloorUsd",
    min: 0,
    max: 50,
    default: 10,
  },
  {
    envKey: "ENTRY_MAX_1H_PUMP_PCT",
    kind: "number",
    field: "entryMax1hPumpPct",
    min: 0,
    max: 200,
    default: 0,
  },
  {
    envKey: "MIN_ENTRY_SIZE_PCT",
    kind: "number",
    field: "minEntrySizePct",
    min: 0,
    max: 1,
    default: 0,
  },
  {
    envKey: "MIN_ENTRY_SIZE_USD",
    kind: "number",
    field: "minEntrySizeUsd",
    min: 0,
    max: 100000,
    default: 0,
  },
  {
    envKey: "RISK_BUDGET_MAX_TRADE_RISK_PCT",
    kind: "number",
    field: "riskBudgetMaxTradeRiskPct",
    min: 0,
    max: 0.25,
    default: 0,
  },
  { envKey: "KELLY_SIZING_ENABLED", kind: "boolean", field: "kellySizingEnabled" },
  {
    envKey: "KELLY_FRACTION_MULTIPLIER",
    kind: "number",
    field: "kellyFractionMultiplier",
    min: 0.05,
    max: 0.5,
    default: 0.25,
  },
  { envKey: "ALLOWED_QUOTE_MINTS", kind: "pubkey-list", field: "allowedQuoteMints" },
  { envKey: "NET_EV_ENTRY_GATE_ENABLED", kind: "boolean", field: "netEvEntryGateEnabled" },
  {
    envKey: "NET_EV_HOLD_HOURS",
    kind: "number",
    field: "netEvHoldHours",
    min: 1,
    max: 4,
    default: 4,
  },
  {
    envKey: "NET_EV_MIN_FEE_TO_COST_RATIO",
    kind: "number",
    field: "netEvMinFeeToCostRatio",
    min: 0,
    max: 100,
    default: 1.5,
  },
  {
    envKey: "NET_EV_MIN_USD",
    kind: "number",
    field: "netEvMinUsd",
    min: 0,
    max: 100,
    default: 0.05,
  },
  { envKey: "EXIT_IMPACT_ENABLED", kind: "boolean", field: "exitImpactEnabled" },
  {
    envKey: "EXIT_IMPACT_MAX_PCT",
    kind: "number",
    field: "exitImpactMaxPct",
    min: 0,
    max: 1,
    default: 0.05,
  },
  {
    envKey: "EXIT_SETTLEMENT_MAX_IMPACT_BPS",
    kind: "number",
    field: "exitSettlementMaxImpactBps",
    min: 100,
    max: 500,
    default: 100,
    integer: true,
  },
  {
    envKey: "SOL_MIN_ENTRY_LAMPORTS",
    kind: "number",
    field: "solMinEntryLamports",
    min: 0,
    max: 1_000_000_000,
    default: 180_000_000,
  },
  {
    envKey: "SOL_GAS_RESERVE_LAMPORTS",
    kind: "number",
    field: "solGasReserveLamports",
    min: 0,
    max: 1_000_000_000,
    default: 20_000_000,
  },
  {
    envKey: "SOL_WRAP_BUFFER_LAMPORTS",
    kind: "number",
    field: "solWrapBufferLamports",
    min: 0,
    max: 1_000_000_000,
    default: 50_000_000,
  },
  {
    envKey: "EXPECTED_PROFIT_MIN_NET_USD",
    kind: "number",
    field: "expectedProfitMinNetUsd",
    min: 0,
    max: 5,
    default: 0,
  },
  {
    envKey: "EXPECTED_PROFIT_HOLDING_MS",
    kind: "number",
    field: "expectedProfitHoldingMs",
    min: 0,
    max: 2_592_000_000,
    default: 0,
  },
  {
    envKey: "EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO",
    kind: "number",
    field: "expectedProfitMinRiskRewardRatio",
    min: 0,
    max: 5,
    default: 0,
  },
  {
    envKey: "POOL_PNL_KILL_SWITCH_ENABLED",
    kind: "boolean",
    field: "poolPnlKillSwitchEnabled",
  },
  {
    envKey: "POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS",
    kind: "number",
    field: "poolPnlKillSwitchMinClosedPositions",
    min: 1,
  },
  {
    envKey: "POOL_PNL_KILL_SWITCH_THRESHOLD_USD",
    kind: "number",
    field: "poolPnlKillSwitchThresholdUsd",
    min: -Number.MAX_SAFE_INTEGER,
    max: 0,
  },
  {
    envKey: "POOL_PNL_KILL_SWITCH_COOLDOWN_MS",
    kind: "number",
    field: "poolPnlKillSwitchCooldownMs",
    min: 1,
    max: 30 * 24 * 60 * 60 * 1000,
  },
  {
    envKey: "POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES",
    kind: "number",
    field: "poolPnlKillSwitchMaxConsecLosses",
    min: 0,
    max: 100,
    default: 2,
  },
  {
    envKey: "POOL_PNL_KILL_SWITCH_MIN_LOSS_USD",
    kind: "number",
    field: "poolPnlKillSwitchMinLossUsd",
    min: 0,
  },
  {
    envKey: "POOL_PNL_KILL_SWITCH_MIN_LOSS_PCT",
    kind: "number",
    field: "poolPnlKillSwitchMinLossPct",
    min: 0,
    max: 1,
  },
  {
    envKey: "POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS",
    kind: "number",
    field: "poolPnlKillSwitchConsecCooldownMs",
    min: 1,
    max: 30 * 24 * 60 * 60 * 1000,
  },
  {
    envKey: "MAX_PER_POOL_ALLOCATION_PCT",
    kind: "number",
    field: "maxPerPoolAllocationPct",
    min: 0,
    max: 1,
  },
  {
    envKey: "SCAN_INTERVAL_MS",
    kind: "number",
    field: "scanIntervalMs",
    min: 10_000,
    max: 3_600_000,
  },
  { envKey: "SCAN_CYCLE_BUDGET_MS", kind: "number", field: "scanCycleBudgetMs", min: 0 },
  { envKey: "ALERTS_ENABLED", kind: "boolean", field: "alertsEnabled" },
  { envKey: "ALERT_COOLDOWN_MINUTES", kind: "number", field: "alertCooldownMinutes", min: 1 },
  { envKey: "ALERT_FEE_MILESTONE_USD", kind: "number", field: "alertFeeMilestoneUsd", min: 0.01 },
  { envKey: "FALLEN_ANGEL_ENABLED", kind: "boolean", field: "fallenAngelEnabled" },
  { envKey: "FALLEN_ANGEL_MIN_TVL_USD", kind: "number", field: "fallenAngelMinTvlUsd", min: 0 },
  {
    envKey: "FALLEN_ANGEL_MIN_DRAWDOWN_PCT",
    kind: "number",
    field: "fallenAngelMinDrawdownPct",
    min: 0,
    max: 1,
  },
  {
    envKey: "FALLEN_ANGEL_MAX_DRAWDOWN_PCT",
    kind: "number",
    field: "fallenAngelMaxDrawdownPct",
    min: 0,
    max: 1,
  },
  {
    envKey: "FALLEN_ANGEL_VOL_BASELINE_MIN",
    kind: "number",
    field: "fallenAngelVolBaselineMin",
    min: 0,
  },
  {
    envKey: "FALLEN_ANGEL_VOL_BASELINE_MAX",
    kind: "number",
    field: "fallenAngelVolBaselineMax",
    min: 0,
  },
  {
    envKey: "FALLEN_ANGEL_MAX_RUGCHECK_SCORE",
    kind: "number",
    field: "fallenAngelMaxRugcheckScore",
    min: 0,
    max: 100,
  },
  {
    envKey: "FALLEN_ANGEL_MIN_HOLDERS",
    kind: "number",
    field: "fallenAngelMinHolders",
    min: 1,
  },
  {
    envKey: "FALLEN_ANGEL_MAX_TOP10_HOLDER_PCT",
    kind: "number",
    field: "fallenAngelMaxTop10HolderPct",
    min: 0,
    max: 1,
  },
  {
    envKey: "FALLEN_ANGEL_INVALIDATION_STOP_PCT",
    kind: "number",
    field: "fallenAngelInvalidationStopPct",
    min: 0,
    max: 1,
  },
  {
    envKey: "FALLEN_ANGEL_MAX_POSITIONS",
    kind: "number",
    field: "fallenAngelMaxPositions",
    min: 1,
  },
  // ── Market-scan mode (DB-overridable; applied on the next engine start) ─
  { envKey: "MARKET_SCAN_ENABLED", kind: "boolean", field: "marketScanEnabled" },
  {
    envKey: "MARKET_SCAN_REFRESH_INTERVAL_MS",
    kind: "number",
    field: "marketScanRefreshIntervalMs",
    min: 60_000,
  },
  {
    envKey: "MARKET_SCAN_UNIVERSE_PAGES",
    kind: "number",
    field: "marketScanUniversePages",
    min: 1,
    max: 10,
  },
  {
    envKey: "MARKET_SCAN_MIN_TVL_USD",
    kind: "number",
    field: "marketScanMinTvlUsd",
    min: 0,
  },
  {
    envKey: "MARKET_SCAN_MAX_TVL_USD",
    kind: "number",
    field: "marketScanMaxTvlUsd",
    min: 0,
    max: 100_000_000,
  },
  {
    envKey: "MARKET_SCAN_MIN_TURNOVER",
    kind: "number",
    field: "marketScanMinTurnover",
    min: 0,
  },
  {
    envKey: "MARKET_SCAN_MAX_TURNOVER",
    kind: "number",
    field: "marketScanMaxTurnover",
    min: 0,
  },
  {
    envKey: "MARKET_SCAN_MIN_FEE_APR",
    kind: "number",
    field: "marketScanMinFeeApr",
    min: 0,
  },
  {
    envKey: "MARKET_SCAN_MAJOR_MIN_FEE_APR",
    kind: "number",
    field: "marketScanMajorMinFeeApr",
    min: 0,
  },
  {
    envKey: "MARKET_SCAN_TOP_K",
    kind: "number",
    field: "marketScanTopK",
    min: 1,
    max: 200,
  },
  {
    envKey: "MARKET_SCAN_MAX_POOLS",
    kind: "number",
    field: "marketScanMaxPools",
    min: 1,
    max: 500,
  },
  {
    envKey: "MARKET_SCAN_MAX_POOLS_PER_PAIR",
    kind: "number",
    field: "marketScanMaxPoolsPerPair",
    min: 0,
    max: 200,
  },
  {
    envKey: "MARKET_SCAN_MIN_HOLDERS",
    kind: "number",
    field: "marketScanMinHolders",
    min: 0,
  },
  {
    envKey: "MARKET_SCAN_MIN_BIN_STEP",
    kind: "number",
    field: "marketScanMinBinStep",
    min: 0,
    max: 100,
    default: 2,
  },
  {
    envKey: "MARKET_SCAN_MAX_BIN_STEP",
    kind: "number",
    field: "marketScanMaxBinStep",
    min: 1,
    max: 2000,
    default: 200,
  },
  // ── Post-#157 tuning knobs (churn / dust / range) ────────────────────────
  { envKey: "DUST_EXIT_USD", kind: "number", field: "dustExitUsd", min: 0 },
  {
    envKey: "TRAILING_STOP_CONFIRM_CYCLES",
    kind: "number",
    field: "trailingStopConfirmCycles",
    min: 1,
    max: 10,
  },
  {
    envKey: "VOLATILITY_EXIT_STDDEV",
    kind: "number",
    field: "volatilityExitStddev",
    min: 0,
  },
  {
    envKey: "ENTRY_RANGE_HALF_WIDTH_BINS",
    kind: "number",
    field: "entryRangeHalfWidthBins",
    min: 0,
    max: 200,
  },
  {
    envKey: "MAX_REBALANCE_RANGE_BINS",
    kind: "number",
    field: "maxRebalanceRangeBins",
    min: 1,
  },
  { envKey: "OOR_COOLDOWN_MS", kind: "number", field: "oorCooldownMs", min: 0 },
  {
    envKey: "OOR_GRACE_PERIOD_CYCLES",
    kind: "number",
    field: "oorGracePeriodCycles",
    min: 1,
  },
  {
    envKey: "FEE_CLAIM_INTERVAL_MS",
    kind: "number",
    field: "feeClaimIntervalMs",
    min: 0,
  },
  {
    envKey: "MIN_REBALANCE_INTERVAL_MS",
    kind: "number",
    field: "minRebalanceIntervalMs",
    min: 0,
  },
  {
    envKey: "REBALANCE_GRACE_FLOOR_MS",
    kind: "number",
    field: "rebalanceGraceFloorMs",
    min: 0,
    default: 3_600_000,
  },
  {
    envKey: "REBALANCE_CRYSTALLIZATION_FACTOR",
    kind: "number",
    field: "rebalanceCrystallizationFactor",
    min: 0,
    max: 2,
    default: 1,
  },
  {
    envKey: "REDISTRIBUTION_TRIGGER_BINS",
    kind: "number",
    field: "redistributionTriggerBins",
    min: 0,
    max: 51,
  },
  {
    envKey: "REDISTRIBUTION_MIN_INTERVAL_MS",
    kind: "number",
    field: "redistributionMinIntervalMs",
    min: 0,
    default: 3_600_000,
  },
  {
    envKey: "REDISTRIBUTION_FLIP_BUFFER_BINS",
    kind: "number",
    field: "redistributionFlipBufferBins",
    min: 0,
    max: 20,
  },
  {
    envKey: "LAUNCH_TAKE_PROFIT_PCT",
    kind: "number",
    field: "launchTakeProfitPct",
    min: 0,
    max: 2,
  },
  { envKey: "TOXIC_GAP_ENABLED", kind: "boolean", field: "toxicGapEnabled" },
  {
    envKey: "TOXIC_GAP_MAX_REFERENCE_AGE_MS",
    kind: "number",
    field: "toxicGapMaxReferenceAgeMs",
    min: 0,
    default: 5_000,
  },
  {
    envKey: "TOXIC_GAP_EXCESS_THRESHOLD_BPS",
    kind: "number",
    field: "toxicGapExcessThresholdBps",
    min: 0,
    default: 0,
  },
  {
    envKey: "TA_EXHAUSTION_MATURITY_FLOOR",
    kind: "boolean",
    field: "taExhaustionMaturityFloor",
  },
  // ── Profitability hot-tuning (paper-aggressive without .env restart) ───────
  { envKey: "LAUNCH_SCAN_ENABLED", kind: "boolean", field: "launchScanEnabled" },
  { envKey: "LAUNCH_EXECUTION_ENABLED", kind: "boolean", field: "launchExecutionEnabled" },
  {
    envKey: "LAUNCH_POSITION_MAX_SIZE_USD",
    kind: "number",
    field: "launchPositionMaxSizeUsd",
    min: 10,
  },
  {
    envKey: "LAUNCH_POSITION_MAX_SIZE_PCT",
    kind: "number",
    field: "launchPositionMaxSizePct",
    min: 0,
    max: 1,
  },
  { envKey: "LAUNCH_TIMEBOX_HOURS", kind: "number", field: "launchTimeboxHours", min: 1, max: 72 },
  {
    envKey: "LAUNCH_STALE_EXIT_MINUTES",
    kind: "number",
    field: "launchStaleExitMinutes",
    min: 0,
    max: 240,
    default: 20,
  },
  { envKey: "LAUNCH_RUNNER_MODE_ENABLED", kind: "boolean", field: "launchRunnerModeEnabled" },
  // Meteora DLMM Pro live seam (venue stays paper-only in the registry).
  { envKey: "DLMM_PRO_LIVE_ENABLED", kind: "boolean", field: "dlmmProLiveEnabled" },
  {
    envKey: "DLMM_PRO_LIVE_MAX_SIZE_USD",
    kind: "number",
    field: "dlmmProLiveMaxSizeUsd",
    min: 5,
    max: 500,
    default: 25,
  },
  {
    envKey: "DLMM_PRO_LIVE_MAX_OPEN_POSITIONS",
    kind: "number",
    field: "dlmmProLiveMaxOpenPositions",
    min: 1,
    max: 5,
    default: 1,
  },
  {
    envKey: "DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS",
    kind: "number",
    field: "dlmmProLiveAboveRangeGraceMs",
    min: 0,
    max: 86_400_000,
    default: 0,
  },
  {
    envKey: "DLMM_PRO_LIVE_MAX_HOLD_HOURS",
    kind: "number",
    field: "dlmmProLiveMaxHoldHours",
    min: 0,
    max: 168,
    default: 0,
  },
  {
    envKey: "DLMM_PRO_LIVE_MAX_TVL_USD",
    kind: "number",
    field: "dlmmProLiveMaxTvlUsd",
    min: 0,
    max: 100_000_000,
    default: 0,
  },
  {
    envKey: "DLMM_PRO_LIVE_MIN_BASE_FEE_PCT",
    kind: "number",
    field: "dlmmProLiveMinBaseFeePct",
    min: 0,
    max: 20,
    default: 0,
  },
  {
    envKey: "DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT",
    kind: "number",
    field: "dlmmProLiveOverheadPaybackMult",
    min: 0,
    max: 20,
    default: 0,
  },
  {
    envKey: "DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT",
    kind: "number",
    field: "dlmmProLiveRangeHalfWidthPct",
    min: 0,
    max: 0.5,
    default: 0,
  },
  // EVM micro-canary live lane. The ticket and slot caps import the guardrail
  // module's hard ceilings so a DB row can never smuggle a larger canary.
  { envKey: "EVM_LIVE_ENABLED", kind: "boolean", field: "evmLiveEnabled" },
  { envKey: "EVM_LIVE_CHAIN", kind: "enum", field: "evmLiveChain", values: ["base", "bsc"] },
  {
    envKey: "EVM_LIVE_MAX_SIZE_USD",
    kind: "number",
    field: "evmLiveMaxSizeUsd",
    min: 1,
    max: EVM_LIVE_HARD_MAX_SIZE_USD,
    default: EVM_LIVE_HARD_MAX_SIZE_USD,
  },
  {
    envKey: "EVM_LIVE_MAX_OPEN_POSITIONS",
    kind: "number",
    field: "evmLiveMaxOpenPositions",
    min: 1,
    max: EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
    default: EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
    integer: true,
  },
  {
    envKey: "EVM_LIVE_MAX_GAS_USD",
    kind: "number",
    field: "evmLiveMaxGasUsd",
    min: 0.01,
    max: 5,
    default: 0.5,
  },
  { envKey: "EVM_SHADOW_PAPER_ENABLED", kind: "boolean", field: "evmShadowPaperEnabled" },
  { envKey: "HOT_WINDOW_ENABLED", kind: "boolean", field: "hotWindowEnabled" },
  {
    envKey: "HOT_WINDOW_REENTRY_BLOCK_MS",
    kind: "number",
    field: "hotWindowReentryBlockMs",
    min: 0,
    default: 3_600_000,
  },
  {
    envKey: "HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED",
    kind: "boolean",
    field: "hotWindowSingleSidedSolEnabled",
  },
  {
    envKey: "HOT_WINDOW_SOL_BID_DEPTH_PCT",
    kind: "number",
    field: "hotWindowSolBidDepthPct",
    min: 0.05,
    max: 0.8,
    default: 0.35,
  },
  {
    envKey: "HOT_WINDOW_MIN_BASE_FEE_PCT",
    kind: "number",
    field: "hotWindowMinBaseFeePct",
    min: 0,
    max: 20,
    default: 0,
  },
  {
    envKey: "HOT_WINDOW_SOL_BID_TOP_OFFSET_PCT",
    kind: "number",
    field: "hotWindowSolBidTopOffsetPct",
    min: 0,
    max: 0.75,
    default: 0,
  },
  {
    envKey: "HOT_WINDOW_SOL_BID_RUNAWAY_PCT",
    kind: "number",
    field: "hotWindowSolBidRunawayPct",
    min: 0,
    max: 5,
    default: 0,
  },
  {
    envKey: "HOT_WINDOW_SOL_BID_EXIT_ON_BELOW_RANGE",
    kind: "boolean",
    field: "hotWindowSolBidExitOnBelowRange",
  },
  { envKey: "MARKET_SCAN_RUNNER_ENABLED", kind: "boolean", field: "marketScanRunnerEnabled" },
  {
    envKey: "MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER",
    kind: "boolean",
    field: "marketScanAllowMintAuthorityRunner",
  },
  {
    envKey: "MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD",
    kind: "number",
    field: "marketScanMintAuthorityRunnerMaxSizeUsd",
    min: 0,
  },
  {
    envKey: "MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_PCT",
    kind: "number",
    field: "marketScanMintAuthorityRunnerMaxSizePct",
    min: 0,
    max: 1,
  },
  { envKey: "MARKET_SCAN_ROTATION_ENABLED", kind: "boolean", field: "marketScanRotationEnabled" },
  { envKey: "NORMAL_LANE_ROTATION_ENABLED", kind: "boolean", field: "normalLaneRotationEnabled" },
  {
    envKey: "NORMAL_LANE_ROTATION_APR_MULT",
    kind: "number",
    field: "normalLaneRotationAprMult",
    min: 1,
    default: 3,
  },
  {
    envKey: "MARKET_SCAN_RUNNER_MIN_FEE_APR",
    kind: "number",
    field: "marketScanRunnerMinFeeApr",
    min: 0,
  },
  {
    envKey: "MARKET_SCAN_RUNNER_MIN_DRIFT_BINS",
    kind: "number",
    field: "marketScanRunnerMinDriftBins",
    min: -100,
    max: 0,
  },
  { envKey: "DEAD_CAT_BOUNCE_GUARD_ENABLED", kind: "boolean", field: "deadCatBounceGuardEnabled" },
  { envKey: "RUG_EXIT_LOSS_PCT", kind: "number", field: "rugExitLossPct", min: 0.05, max: 1 },
  {
    envKey: "RUG_TOKEN_BLOCK_MS",
    kind: "number",
    field: "rugTokenBlockMs",
    min: 3_600_000,
    max: 2_592_000_000,
  },
  { envKey: "HARVEST_MIN_NET_USD", kind: "number", field: "harvestMinNetUsd", min: 0 },
  { envKey: "HARVEST_MAX_COST_PCT", kind: "number", field: "harvestMaxCostPct", min: 0 },
  {
    envKey: "HARVEST_TX_COST_USD_EST",
    kind: "number",
    field: "harvestTxCostUsdEst",
    min: 0,
  },
  {
    envKey: "MIN_YIELD_EXIT_AGE_MS",
    kind: "number",
    field: "minYieldExitAgeMs",
    min: 0,
  },
  { envKey: "FEE_DECAY_EXIT_ENABLED", kind: "boolean", field: "feeDecayExitEnabled" },
  {
    envKey: "FEE_DECAY_EXIT_PCT",
    kind: "number",
    field: "feeDecayExitPct",
    min: 0.01,
    max: 1,
    default: 0.25,
  },
  {
    envKey: "FEE_DECAY_EXIT_MIN_AGE_MS",
    kind: "number",
    field: "feeDecayExitMinAgeMs",
    min: 0,
    max: 86_400_000,
    default: 900_000,
  },
  {
    envKey: "FEE_STARVATION_AGE_MS",
    kind: "number",
    field: "feeStarvationAgeMs",
    min: 0,
    max: 2_592_000_000,
  },
  {
    envKey: "FEE_STARVATION_MIN_FEES_USD",
    kind: "number",
    field: "feeStarvationMinFeesUsd",
    min: 0,
    max: 100,
  },
  {
    envKey: "MAX_POSITION_LOSS_PCT",
    kind: "number",
    field: "maxPositionLossPct",
    min: 0,
    max: 1,
  },
  {
    envKey: "SINGLE_SIDED_MAX_POSITION_LOSS_PCT",
    kind: "number",
    field: "singleSidedMaxPositionLossPct",
    min: 0,
    max: 1,
  },
  {
    envKey: "SINGLE_SIDED_OOR_ABOVE_EXIT_ENABLED",
    kind: "boolean",
    field: "singleSidedOorAboveExitEnabled",
  },
  {
    envKey: "SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD",
    kind: "number",
    field: "singleSidedOorAboveMinNetUsd",
    min: 0,
    max: 1000,
  },
  {
    envKey: "NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED",
    kind: "boolean",
    field: "normalEntryBelowSpotBidaskEnabled",
  },
  {
    envKey: "NORMAL_BIDASK_TOP_OFFSET_PCT",
    kind: "number",
    field: "normalBidaskTopOffsetPct",
    min: 0,
    max: 0.3,
  },
  {
    envKey: "NORMAL_BIDASK_MIN_BAND_BINS",
    kind: "number",
    field: "normalBidaskMinBandBins",
    min: 10,
    max: 69,
    integer: true,
  },
  {
    envKey: "NORMAL_BIDASK_MAX_HOLD_HOURS",
    kind: "number",
    field: "normalBidaskMaxHoldHours",
    min: 0,
    max: 168,
  },
  {
    envKey: "NORMAL_BIDASK_RUNAWAY_PCT",
    kind: "number",
    field: "normalBidaskRunawayPct",
    min: 0,
    max: 200,
  },
  {
    envKey: "POSITION_LOSS_CAP_CONFIRM_POLLS",
    kind: "number",
    field: "positionLossCapConfirmPolls",
    min: 1,
    max: 10,
    default: 1,
    integer: true,
  },
  {
    envKey: "POSITION_RISK_POLL_MS",
    kind: "number",
    field: "positionRiskPollMs",
    min: 0,
    max: 300_000,
  },
  {
    envKey: "TREMOR_EXIT_MIN_DROPS",
    kind: "number",
    field: "tremorExitMinDrops",
    min: 0,
    max: 10,
  },
  {
    envKey: "TREMOR_EXIT_DROP_PCT",
    kind: "number",
    field: "tremorExitDropPct",
    min: 0.01,
    max: 0.25,
  },
  {
    envKey: "TREMOR_EXIT_BOUNCE_PCT",
    kind: "number",
    field: "tremorExitBouncePct",
    min: 0,
    max: 0.15,
  },
  { envKey: "MAKER_UNWIND_ENABLED", kind: "boolean", field: "makerUnwindEnabled" },
  {
    envKey: "MAKER_UNWIND_WIDTH_BINS",
    kind: "number",
    field: "makerUnwindWidthBins",
    min: 2,
    max: 70,
  },
  {
    envKey: "MAKER_UNWIND_TIMEOUT_MS",
    kind: "number",
    field: "makerUnwindTimeoutMs",
    min: 60_000,
    max: 86_400_000,
  },
  {
    envKey: "MAKER_UNWIND_MAX_LOSS_PCT",
    kind: "number",
    field: "makerUnwindMaxLossPct",
    min: 0.001,
    max: 1,
  },
  {
    envKey: "POSITION_STALE_READ_MS",
    kind: "number",
    field: "positionStaleReadMs",
    min: 0,
    max: 86_400_000,
  },
  {
    envKey: "POSITION_STALE_EXIT_MS",
    kind: "number",
    field: "positionStaleExitMs",
    min: 0,
    max: 86_400_000,
  },
  { envKey: "LADDER_ENABLED", kind: "boolean", field: "ladderEnabled" },
  { envKey: "LADDER_TIGHT_MULT", kind: "number", field: "ladderTightMult", min: 0.1, max: 2 },
  { envKey: "LADDER_WIDE_MULT", kind: "number", field: "ladderWideMult", min: 0.1, max: 3 },
  {
    envKey: "MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS",
    kind: "number",
    field: "marketScanMaxNegativeDriftBins",
    min: -100,
    max: 0,
  },
  // ── Profitability analytics + execution-quality gates (v0.8) ──────────────
  { envKey: "BIN_CROWDING_ENABLED", kind: "boolean", field: "binCrowdingEnabled" },
  {
    envKey: "BIN_CROWDING_MIN_WEIGHTED_SHARE",
    kind: "number",
    field: "binCrowdingMinWeightedShare",
    min: 0,
    max: 1,
    default: 0.35,
  },
  {
    envKey: "BIN_CROWDING_MIN_WORST_BIN_SHARE",
    kind: "number",
    field: "binCrowdingMinWorstBinShare",
    min: 0,
    max: 1,
    default: 0.65,
  },
  {
    envKey: "BIN_CROWDING_MAX_CONTESTED_BINS",
    kind: "number",
    field: "binCrowdingMaxContestedBins",
    min: 0,
    max: 200,
    default: 4,
  },
  {
    envKey: "BIN_CROWDING_HORIZON_BINS",
    kind: "number",
    field: "binCrowdingHorizonBins",
    min: 1,
    max: 200,
    default: 10,
  },
  { envKey: "DYNAMIC_FEE_REGIME_ENABLED", kind: "boolean", field: "dynamicFeeRegimeEnabled" },
  {
    envKey: "FEE_BURST_PERCENTILE",
    kind: "number",
    field: "feeBurstPercentile",
    min: 50,
    max: 100,
    default: 95,
  },
  {
    envKey: "FEE_BURST_MIN_HISTORY",
    kind: "number",
    field: "feeBurstMinHistory",
    min: 2,
    // Cannot exceed the per-pool ratio ring (DYNAMIC_FEE_REGIME_MAX_HISTORY):
    // a higher floor could never be satisfied, so the damper stays inert.
    max: 32,
    default: 8,
  },
  {
    envKey: "FEE_DEATH_RATIO_FLOOR",
    kind: "number",
    field: "feeDeathRatioFloor",
    min: 0,
    max: 1,
    default: 0.05,
  },
  {
    envKey: "FEE_DEATH_CONFIRM_TICKS",
    kind: "number",
    field: "feeDeathConfirmTicks",
    min: 1,
    // Detection receives at most the ring's retained prints + this cycle's
    // observation, so a larger value could never confirm fee death.
    max: 32,
    default: 3,
  },
  { envKey: "SIBLING_POOL_GUARD_ENABLED", kind: "boolean", field: "siblingPoolGuardEnabled" },
  { envKey: "BLOCK_STOCK_LOOKALIKES", kind: "boolean", field: "blockStockLookalikes" },
  {
    envKey: "HOLDER_CLUSTER_SCREENING_ENABLED",
    kind: "boolean",
    field: "holderClusterScreeningEnabled",
  },
  {
    envKey: "HOLDER_CLUSTER_MAX_TOP10_PCT",
    kind: "number",
    field: "holderClusterMaxTop10Pct",
    min: 0,
    max: 100,
    default: 60,
  },
  {
    envKey: "HOLDER_CLUSTER_MAX_INSIDER_PCT",
    kind: "number",
    field: "holderClusterMaxInsiderPct",
    min: 0,
    max: 100,
    default: 20,
  },
  {
    envKey: "HOLDER_CLUSTER_MAX_SINGLE_OWNER_PCT",
    kind: "number",
    field: "holderClusterMaxSingleOwnerPct",
    min: 0,
    max: 100,
    default: 15,
  },
  {
    envKey: "MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT",
    kind: "number",
    field: "maxSingleHolderDumpImpactPct",
    min: 0,
    max: 0.99,
    default: 0,
  },
  {
    envKey: "HOLDER_CLUSTER_MIN_LP_PROVIDERS",
    kind: "number",
    field: "holderClusterMinLpProviders",
    min: 0,
    max: 10_000,
    default: 8,
  },
  {
    envKey: "HOLDER_CLUSTER_TICKET_TVL_PCT",
    kind: "number",
    field: "holderClusterTicketTvlPct",
    min: 0,
    max: 1,
    default: 0.02,
  },
  { envKey: "RUNNER_SELL_LADDER_ENABLED", kind: "boolean", field: "runnerSellLadderEnabled" },
  {
    envKey: "RUNNER_SELL_LADDER_GAP_BINS",
    kind: "number",
    field: "runnerSellLadderGapBins",
    min: 0,
    max: 50,
    default: 1,
  },
  {
    envKey: "RUNNER_SELL_LADDER_HALF_WIDTH_BINS",
    kind: "number",
    field: "runnerSellLadderHalfWidthBins",
    min: 1,
    max: 100,
    default: 5,
  },
  // ── Typed string/enum/list knobs (validators mirror the env loader) ──────
  { envKey: "WATCHLIST_POOLS", kind: "pubkey-list", field: "watchlistPools" },
  { envKey: "STABLECOIN_MINTS", kind: "pubkey-list", field: "stablecoinMints" },
  {
    envKey: "ENTRY_STRATEGY_TYPE",
    kind: "enum",
    field: "entryStrategyType",
    values: ["spot", "curve", "bidask", "auto"],
  },
  {
    envKey: "REBALANCE_DIRECTION",
    kind: "enum",
    field: "rebalanceDirection",
    values: ["both", "up", "down"],
  },
  {
    envKey: "LAUNCH_TAKE_PROFIT_DENOMINATION",
    kind: "enum",
    field: "launchTakeProfitDenomination",
    values: ["usd", "sol"],
  },
  {
    envKey: "FEE_DESTINATION",
    kind: "enum",
    field: "feeDestination",
    values: ["compound", "accumulate-quote", "accumulate-sol"],
  },
  {
    envKey: "UPDATE_CHANNEL",
    kind: "enum",
    field: "updateChannel",
    values: ["stable", "beta", "dev", "canary"],
  },
  {
    envKey: "AUTONOMOUS_TOKEN_MODE",
    kind: "enum",
    field: "autonomousTokenMode",
    values: ["off", "shadow", "canary", "live"],
  },
  // ── Default-on mass lanes + entry funding (runtime-tunable) ──────────────
  { envKey: "TA_GATE_ENABLED", kind: "boolean", field: "taGateEnabled" },
  { envKey: "TA_LIMIT_PROXY_ENABLED", kind: "boolean", field: "taLimitProxyEnabled" },
  { envKey: "TA_EXHAUSTION_ENABLED", kind: "boolean", field: "taExhaustionEnabled" },
  { envKey: "AUTO_SWAP_ENTRY", kind: "boolean", field: "autoSwapEntry" },
  // System One (Clef-2) non-secret knobs. Credentials
  // (CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN) deliberately stay OUT of
  // this allowlist — secrets live only in .env (0600), never DB rows.
  { envKey: "SYSTEMONE_ENABLED", kind: "boolean", field: "systemOneEnabled" },
  {
    envKey: "SYSTEMONE_TIMEOUT_MS",
    kind: "number",
    field: "systemOneTimeoutMs",
    min: 1_000,
    max: 60_000,
  },
  {
    envKey: "SYSTEMONE_CACHE_TTL_MS",
    kind: "number",
    field: "systemOneCacheTtlMs",
    min: 60_000,
    max: 86_400_000,
  },
  {
    envKey: "SYSTEMONE_STRESS_HALVE_ENABLED",
    kind: "boolean",
    field: "systemOneStressHalveEnabled",
  },
  {
    envKey: "SYSTEMONE_STRESS_HALVE_THRESHOLD",
    kind: "number",
    field: "systemOneStressHalveThreshold",
    min: 0,
    max: 1,
  },
  { envKey: "SYSTEMONE_PROVIDER", kind: "string", field: "systemOneProvider" },
  { envKey: "SYSTEMONE_MODEL", kind: "string", field: "systemOneModel" },
  {
    envKey: "SYSTEMONE_MODELS_DEV_ENABLED",
    kind: "boolean",
    field: "systemOneModelsDevEnabled",
  },
  {
    envKey: "SYSTEMONE_MAX_QUESTIONS_PER_CALL",
    kind: "number",
    field: "systemOneMaxQuestionsPerCall",
    min: 0,
    max: 10_000,
  },
  {
    envKey: "SYSTEMONE_MAX_CONTEXT_TOKENS",
    kind: "number",
    field: "systemOneMaxContextTokens",
    min: 0,
    max: 10_000_000,
  },
  {
    envKey: "SYSTEMONE_MAX_CALLS_PER_HOUR",
    kind: "number",
    field: "systemOneMaxCallsPerHour",
    min: 1,
    max: 10_000,
  },
  {
    envKey: "SYSTEMONE_DAILY_BUDGET_USD",
    kind: "number",
    field: "systemOneDailyBudgetUsd",
    min: 0,
    max: 1_000,
    rejectNegative: true,
  },
  // Harness proposal knobs (mode is the supervised/autonomous switch).
  {
    envKey: "AGENT_PROPOSAL_MODE",
    kind: "enum",
    field: "agentProposalMode",
    values: ["autonomous", "supervised"],
  },
  {
    envKey: "AGENT_PROPOSAL_STALE_MS",
    kind: "number",
    field: "agentProposalStaleMs",
    min: 10_000,
    max: 1_800_000,
  },
  {
    envKey: "AGENT_PROPOSAL_MAX_QUEUE_SIZE",
    kind: "number",
    field: "agentProposalMaxQueueSize",
    min: 1,
    max: 1000,
  },
  {
    envKey: "AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT",
    kind: "number",
    field: "agentProposalMaxPositionSizePct",
    min: 0,
    max: 1,
  },
  {
    envKey: "AGENT_PROPOSAL_MIN_CONFIDENCE",
    kind: "number",
    field: "agentProposalMinConfidence",
    min: 0,
    max: 1,
  },
];

/** DB_CONFIG_KEYS entries carry `name` (= envKey) for the CLI's benefit. */
export const DB_CONFIG_KEYS: ReadonlyArray<DbConfigSpec> = DB_CONFIG_KEY_DEFS.map((spec) => ({
  ...spec,
  name: spec.envKey,
}));

/**
 * AppConfig fields this base does not declare yet but that land with a newer
 * feature branch (market-scan mode). Kept as an explicit allowlist so
 * legitimate forward references keep working while a typo in a spec's
 * `field` still fails loudly (warn + skip) instead of silently creating an
 * unused property.
 */
const FORWARD_REFERENCE_FIELDS: ReadonlySet<string> = new Set([
  "marketScanEnabled",
  "marketScanRefreshIntervalMs",
  "marketScanUniversePages",
  "marketScanMinTvlUsd",
  "marketScanMinFeeApr",
  "marketScanMajorMinFeeApr",
  "marketScanTopK",
  "marketScanMaxPools",
  "marketScanMinHolders",
  "marketScanMinBinStep",
  "marketScanMaxBinStep",
  "maxPositionLossPct",
  "positionStaleReadMs",
  "positionStaleExitMs",
]);

export function findDbConfigSpec(envKey: string): DbConfigSpec | undefined {
  return DB_CONFIG_KEYS.find((spec) => spec.envKey === envKey);
}

/**
 * Parse a raw DB row value for a spec. Returns null when the value is not a
 * valid instance of the spec's kind (or falls outside the clamp bounds after
 * clamping) — the caller treats null as "row ignored, keep current value".
 * Numbers are clamped to [min, max] (mirroring the env loader's
 * `validatedNumber` clamp semantics), never bounced.
 */
const DB_TRUE_LITERALS: ReadonlySet<string> = new Set(["true", "yes", "on", "1", "y"]);
const DB_FALSE_LITERALS: ReadonlySet<string> = new Set(["false", "no", "off", "0", "n"]);

function parseBooleanDbConfigValue(trimmed: string): boolean | null {
  // Same literal set as config-service parseConfigBoolean (kept local: this
  // module is imported BY config-service, so importing back would cycle).
  const normalized = trimmed.toLowerCase();
  if (DB_TRUE_LITERALS.has(normalized)) return true;
  if (DB_FALSE_LITERALS.has(normalized)) return false;
  return null;
}

function parsePubkeyListDbConfigValue(trimmed: string): string[] | null {
  const list = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const candidate of list) {
    if (!isValidSolanaPublicKey(candidate)) return null;
  }
  return list;
}

function clampDbConfigNumber(spec: DbConfigSpec, value: number): number {
  if (spec.min !== undefined && value < spec.min) return spec.min;
  if (spec.max !== undefined && value > spec.max) return spec.max;
  return value;
}

// oxlint-disable-next-line complexity -- per-kind parser matrix.
export function parseDbConfigValue(
  spec: DbConfigSpec,
  raw: string,
): string | number | boolean | string[] | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    // Pubkey lists parse empty to an empty list (STABLECOIN_MINTS="" is the
    // intentional-empty allowlist case: disable the allowlist).
    if (spec.kind === "pubkey-list") return [];
    return null;
  }
  if (spec.kind === "boolean") return parseBooleanDbConfigValue(trimmed);
  if (spec.kind === "enum") {
    return (spec.values ?? []).includes(trimmed) ? trimmed : null;
  }
  if (spec.kind === "string") return trimmed;
  if (spec.kind === "pubkey-list") return parsePubkeyListDbConfigValue(trimmed);
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return null;
  if (spec.rejectNegative === true && value < 0) return null;
  const clamped = clampDbConfigNumber(spec, value);
  // Match the env loader's integer normalization (Math.ceil) so a DB row can
  // never report a fractional count while enforcement rounds it up.
  return spec.integer === true ? Math.ceil(clamped) : clamped;
}

/**
 * True when `field` is declared on AppConfig (present on the resolved base
 * object) or listed in FORWARD_REFERENCE_FIELDS. Guards applyDbConfigOverrides
 * so a typo in a spec's `field` cannot silently create an unused property.
 */
export function isKnownConfigField(field: string, base: AppConfig): boolean {
  return FORWARD_REFERENCE_FIELDS.has(field) || Object.prototype.hasOwnProperty.call(base, field);
}

/**
 * Apply DB overrides onto a resolved AppConfig. Only keys whose env var is
 * UNSET take the DB value; the env var always wins. Malformed rows are
 * skipped with a warning; rows whose spec field is neither declared on
 * AppConfig nor an explicit forward reference are skipped with a warning
 * (typo guard). After the loop, an inverted market-scan bin-step range is
 * normalized (max raised to min) with a warning. Returns a new object
 * (never mutates `base`).
 */
function defaultDbFieldString(spec: DbConfigSpec): string {
  if (spec.kind === "enum") return spec.values?.[0] ?? "default";
  if (spec.default !== undefined) return String(spec.default);
  return "default";
}

function applySingleDbOverride(
  next: AppConfig,
  spec: DbConfigSpec,
  base: AppConfig,
  overrides: ReadonlyMap<string, string>,
  reportWarning?: (name: string, raw: string, applied: string) => void,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AppConfig {
  // Env wins over the DB, always — but an EMPTY env value is "unset" and
  // falls through to the DB row, except INTENTIONAL_EMPTY_KEYS where ""
  // is itself the operator's value. `env` is the caller's EFFECTIVE record:
  // a reload passes its rebuilt layers so a value added/removed in
  // `.env`/config.toml changes precedence instead of being judged against the
  // boot snapshot.
  const envValue = env[spec.envKey];

  if (envValue !== undefined && (envValue !== "" || INTENTIONAL_EMPTY_KEYS.has(spec.envKey))) {
    return next;
  }
  const raw = overrides.get(dbConfigKey(spec.envKey));
  if (raw === undefined) return next;
  // Typo guard: the field must be declared on AppConfig or be an explicit
  // forward reference to a newer feature branch's config; otherwise the
  // row would silently create an unused property and the setting would
  // have no effect.
  if (!isKnownConfigField(spec.field, base)) {
    logger.warn("Skipping DB config row for unknown AppConfig field", {
      key: spec.envKey,
      field: spec.field,
    });
    return next;
  }
  const value = parseDbConfigValue(spec, raw);
  if (value === null) {
    logger.warn("Skipping malformed DB config row", { key: spec.envKey, raw });
    reportWarning?.(spec.envKey, raw, defaultDbFieldString(spec));
    return next;
  }
  return writeDbConfigValue(next, spec, value);
}

/**
 * Narrowed write: booleans, numbers, and enum/string literals spread onto
 * both optional (absent = safe off) and required AppConfig fields. Pubkey
 * lists land as string[] — except stablecoinMints, whose AppConfig shape is
 * a Set. Malformed rows never reach here (dropped in the caller).
 */
function writeDbConfigValue(
  next: AppConfig,
  spec: DbConfigSpec,
  value: string | number | boolean | string[],
): AppConfig {
  if (Array.isArray(value)) {
    const listValue: string[] | ReadonlySet<string> =
      spec.field === "stablecoinMints" || spec.field === "allowedQuoteMints"
        ? new Set(value)
        : value;
    return { ...next, [spec.field]: listValue };
  }
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object Boolean]" || tag === "[object Number]" || tag === "[object String]") {
    // SAFETY: parseDbConfigValue's kind dispatch establishes the primitive type.
    return { ...next, [spec.field]: value as string | number | boolean };
  }
  return next;
}

function resolveBinStepEndNumber(spec: DbConfigSpec, raw: string | undefined): number | undefined {
  const parsed = raw === undefined ? spec.default : parseDbConfigValue(spec, raw);
  if (Object.prototype.toString.call(parsed) === "[object Number]") {
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    return parsed as number;
  }
  return undefined;
}

function normalizeBinStepRange(
  next: AppConfig,
  overrides: ReadonlyMap<string, string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AppConfig {
  // ── Market-scan bin-step range cross-check ──────────────────────────────
  // Individual clamps permit MIN > MAX (e.g. MIN=100, MAX=1), which would
  // make every pool fail the bin-step filter. Resolve both ends with the
  // same env > DB > default precedence and normalize an inverted range by
  // raising the max to the min (never narrows the operator's lower bound).
  // `env` is the caller's EFFECTIVE record: a reload must judge precedence
  // against its rebuilt layers, not the boot `process.env` snapshot (which
  // would let inverted DB rows normalize the reloaded values silently).
  const binMinSpec = findDbConfigSpec("MARKET_SCAN_MIN_BIN_STEP");
  const binMaxSpec = findDbConfigSpec("MARKET_SCAN_MAX_BIN_STEP");
  if (binMinSpec === undefined || binMaxSpec === undefined) return next;
  const envOrOverride = (spec: DbConfigSpec): string | undefined => {
    const envRaw = env[spec.envKey];
    // Empty env = unset (bin-step keys are not intentional-empty).
    return envRaw === ""
      ? overrides.get(dbConfigKey(spec.envKey))
      : (envRaw ?? overrides.get(dbConfigKey(spec.envKey)));
  };
  const binMinRaw = envOrOverride(binMinSpec);
  const binMaxRaw = envOrOverride(binMaxSpec);
  const binMinNum = resolveBinStepEndNumber(binMinSpec, binMinRaw);
  const binMaxNum = resolveBinStepEndNumber(binMaxSpec, binMaxRaw);
  if (binMinNum === undefined || binMaxNum === undefined) return next;
  if (binMinNum <= binMaxNum) return next;
  logger.warn("Inverted market-scan bin-step range; raising max to min", {
    marketScanMinBinStep: binMinNum,
    marketScanMaxBinStep: binMaxNum,
  });
  return { ...next, [binMinSpec.field]: binMinNum, [binMaxSpec.field]: binMinNum };
}

function systemOneModelExplicitInEnv(env: Readonly<Record<string, string | undefined>>): boolean {
  const envModel = env.SYSTEMONE_MODEL;
  return envModel !== undefined && envModel.trim() !== "";
}

function systemOneModelExplicitInOverrides(overrides: ReadonlyMap<string, string>): boolean {
  const modelSpec = findDbConfigSpec("SYSTEMONE_MODEL");
  const modelRaw = overrides.get(dbConfigKey("SYSTEMONE_MODEL"));
  return (
    modelSpec !== undefined &&
    modelRaw !== undefined &&
    parseDbConfigValue(modelSpec, modelRaw) !== null
  );
}

function systemOneModelExplicitInBase(base: AppConfig): boolean {
  const baseProvider = normalizeSystemOneProvider(
    base.systemOneProvider ?? "cloudflare-workers-ai",
  );
  const baseDefault = defaultSystemOneModelForProvider(baseProvider);
  const baseModel = base.systemOneModel;
  return baseModel !== undefined && baseModel.trim() !== "" && baseModel !== baseDefault;
}

function resolveSystemOneModelDefault(
  next: AppConfig,
  base: AppConfig,
  overrides: ReadonlyMap<string, string>,
  env: Readonly<Record<string, string | undefined>>,
): AppConfig {
  const hasModelField =
    Object.prototype.hasOwnProperty.call(next, "systemOneModel") ||
    Object.prototype.hasOwnProperty.call(base, "systemOneModel");
  if (!hasModelField) return next;
  if (
    systemOneModelExplicitInEnv(env) ||
    systemOneModelExplicitInOverrides(overrides) ||
    systemOneModelExplicitInBase(base)
  ) {
    return next;
  }
  const finalProvider = normalizeSystemOneProvider(
    next.systemOneProvider ?? base.systemOneProvider ?? "cloudflare-workers-ai",
  );
  return { ...next, systemOneModel: defaultSystemOneModelForProvider(finalProvider) };
}

export function applyDbConfigOverrides(
  base: AppConfig,
  overrides: ReadonlyMap<string, string>,
  reportWarning?: (name: string, raw: string, applied: string) => void,
  env: Readonly<Record<string, string | undefined>> = process.env,
): AppConfig {
  let next: AppConfig = base;
  for (const spec of DB_CONFIG_KEYS) {
    next = applySingleDbOverride(next, spec, base, overrides, reportWarning, env);
  }
  return resolveSystemOneModelDefault(
    normalizeBinStepRange(next, overrides, env),
    base,
    overrides,
    env,
  );
}

/**
 * Read all `config.*` rows from the SQLite metadata table. Fail-open: returns
 * an empty map when the DB file is absent/unreadable or the metadata table
 * does not exist (fresh install or pre-v9 DB — the env/defaults stand).
 * Opens with a plain (non-migrating) connection and closes it immediately.
 */
export function readDbConfigOverrides(dbPath: string): ReadonlyMap<string, string> {
  if (!dbPath || dbPath === ":memory:" || !fs.existsSync(dbPath)) return new Map<string, string>();
  try {
    // Pin the extension-capable SQLite BEFORE the first open: this is often the
    // FIRST Database the engine touches (config load precedes createDatabase),
    // and once Bun's bundled SQLite auto-loads the process-wide one-shot is
    // spent — sqlite-vec would then be permanently disabled.
    setupCustomSQLite();
    const db = new Database(dbPath);
    try {
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const rows = db
        .query("SELECT key, value FROM metadata WHERE key LIKE ?")
        .all(`${DB_CONFIG_PREFIX}%`) as Array<{ key: string; value: string }>;
      return new Map(rows.map((row) => [row.key, row.value]));
    } catch {
      return new Map<string, string>();
    } finally {
      db.close();
    }
  } catch {
    return new Map<string, string>();
  }
}
