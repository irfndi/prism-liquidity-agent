/**
 * Shared numeric limit registry for layered config validation.
 *
 * Tier 0 `prism.toml` validation and (later) config-pack import both read the
 * SAME declared ranges the engine loader uses, plus the audit range fixes
 * (`docs/config-layers.md` §2.2 / §10): a value outside its declared range is
 * a validation error in `prism.toml`, never a silent clamp.
 *
 * The loader's `validatedNumber(name, min, fallback, max)` calls remain the
 * runtime clamp truth; this registry mirrors their declared bounds so strict
 * schema consumers cannot drift from the loader.
 */

export interface NumericLimit {
  readonly min: number;
  readonly max?: number | undefined;
  readonly fallback: number;
  readonly integer?: boolean | undefined;
}

/** Declared ceiling of `LAUNCH_SCAN_TOP_K`; the wash-evidence window caps here. */
export const LAUNCH_SCAN_TOP_K_MAX = 30;

const NUMERIC_CONFIG_LIMITS: ReadonlyMap<string, NumericLimit> = new Map([
  // Tier 0 operator keys (mirror the validatedNumber call sites).
  ["MAX_ENTRY_SIZE_PCT", { min: 0, max: 1, fallback: 0.05 }],
  ["MAX_OPEN_POSITIONS", { min: 1, fallback: 3, integer: true }],
  ["MAX_PER_POOL_ALLOCATION_PCT", { min: 0, max: 1, fallback: 0.4 }],
  ["MAX_DAILY_DRAWDOWN_PCT", { min: 0, max: 100, fallback: 5 }],
  ["STOP_LOSS_PCT", { min: 0, max: 1, fallback: 0.15 }],
  ["MAX_LOSS_PCT", { min: 0.05, max: 1, fallback: 0.15 }],
  ["MIN_POOL_TVL_USD", { min: 0, fallback: 50_000 }],
  ["MIN_ENTRY_SIZE_USD", { min: 0, max: 100_000, fallback: 0 }],
  ["CAPITAL_PER_POSITION_PCT", { min: 0, max: 1, fallback: 0 }],
  ["CAPITAL_DEPLOYED_PCT", { min: 0, max: 1, fallback: 0 }],
  ["POSITION_RISK_POLL_MS", { min: 0, max: 300_000, fallback: 30_000 }],
  ["MAX_CONSECUTIVE_EXECUTION_FAILURES", { min: 1, fallback: 3, integer: true }],
  // Phase 2 unit normalization (ms durations + price-bps volatility threshold).
  ["VOLATILITY_EXIT_PRICE_BPS", { min: 0, max: 10_000, fallback: 500 }],
  ["OOR_GRACE_PERIOD_MS", { min: 0, fallback: 1_800_000 }],
  ["OOR_RECOVERY_LOOKBACK_MS", { min: 0, fallback: 6_000_000 }],
  ["TRAILING_STOP_CONFIRM_MS", { min: 0, max: 6_000_000, fallback: 1_200_000 }],
  ["MARKET_SCAN_RUNNER_CONFIRM_MS", { min: 0, max: 2_400_000, fallback: 1_200_000 }],
  // Audit §10 range fixes (declared ranges shared with packs / prism.toml).
  ["MAX_SWAP_SLIPPAGE_BPS", { min: 0, max: 50, fallback: 50, integer: true }],
  ["MAX_SWAP_PRICE_IMPACT_BPS", { min: 0, max: 100, fallback: 100, integer: true }],
  ["EXIT_SETTLEMENT_MAX_IMPACT_BPS", { min: 100, max: 500, fallback: 100, integer: true }],
  [
    "LAUNCH_SCAN_TOP_K",
    { min: 1, max: LAUNCH_SCAN_TOP_K_MAX, fallback: LAUNCH_SCAN_TOP_K_MAX, integer: true },
  ],
]);

export function numericConfigLimitFor(key: string): NumericLimit | undefined {
  return NUMERIC_CONFIG_LIMITS.get(key);
}

/**
 * Validate a numeric value against the shared limit registry. Returns a
 * human-readable reason when out of range / non-integer, null when valid.
 */
export function numericLimitViolation(key: string, value: number): string | null {
  const limit = numericConfigLimitFor(key);
  if (limit === undefined) return null;
  if (!Number.isFinite(value)) return "must be a finite number";
  if (limit.integer === true && !Number.isInteger(value)) return "must be an integer";
  if (value < limit.min) return `must be >= ${limit.min}`;
  if (limit.max !== undefined && value > limit.max) return `must be <= ${limit.max}`;
  return null;
}
