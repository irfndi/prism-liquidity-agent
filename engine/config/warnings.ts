import { createLogger } from "../logger.js";
import { isLiveExecutionSupported } from "../venue.js";

const logger = createLogger("ConfigService");

/**
 * Config warning/clamp policy shared by the loader and the pure parsers.
 * Kept free of Effect context so both `config-service.ts` and
 * `config/parse.ts` can record overrides without a service dependency.
 */

/** One structured record per config value the loader had to override
 *  (garbage, out-of-bounds clamp, inverted band, stale credential) or per
 *  deprecated-but-honored key that was explicitly set. */
export interface ConfigWarning {
  readonly name: string;
  readonly raw: string;
  readonly applied: string;
  /** Set for a deprecated-but-honored key: its canonical replacement. */
  readonly replacement?: string;
}

/** Module-level collector: every validated* helper and band guard pushes
 *  here (and logger.warns) so `prism config show`/doctor and tests can read
 *  the exact overrides loadConfig applied. Accumulates across loads; call
 *  clearConfigWarnings() to reset. */
export const configWarnings: ConfigWarning[] = [];

export function clearConfigWarnings(): void {
  configWarnings.length = 0;
}

export function recordConfigWarning(name: string, raw: string, applied: string): void {
  configWarnings.push({ name, raw, applied });
  logger.warn("Config value overridden", { name, raw, applied });
}

/** Deprecated-but-honored config keys: the loader warns when one is
 *  explicitly set, but the value is still applied unchanged until the key
 *  moves to `RETIRED_CONFIG_KEYS` (docs/config-surface-diet.md). */
export interface DeprecatedConfigKey {
  readonly replacement: string;
  readonly note: string;
}

export const DEPRECATED_CONFIG_KEYS: ReadonlyMap<string, DeprecatedConfigKey> = new Map([
  [
    "MARKET_SCAN_MIN_TOKEN_MCAP_USD",
    {
      replacement: "MARKET_SCAN_MIN_TOKEN_MARKET_CAP_USD",
      note: "positive-value alias for the canonical established-coin market-cap floor",
    },
  ],
  [
    "VOLATILITY_EXIT_STDDEV",
    {
      replacement: "VOLATILITY_EXIT_PRICE_BPS",
      note: "raw-bin threshold superseded by the scale-invariant price-bps gate",
    },
  ],
  [
    "OOR_GRACE_PERIOD_CYCLES",
    {
      replacement: "OOR_GRACE_PERIOD_MS",
      note: "cycle count superseded by the wall-clock duration window",
    },
  ],
  [
    "OOR_RECOVERY_LOOKBACK_CYCLES",
    {
      replacement: "OOR_RECOVERY_LOOKBACK_MS",
      note: "cycle count superseded by the wall-clock duration window",
    },
  ],
  [
    "TRAILING_STOP_CONFIRM_CYCLES",
    {
      replacement: "TRAILING_STOP_CONFIRM_MS",
      note: "cycle count superseded by the wall-clock duration window",
    },
  ],
  [
    "MARKET_SCAN_RUNNER_CONFIRM_CYCLES",
    {
      replacement: "MARKET_SCAN_RUNNER_CONFIRM_MS",
      note: "cycle count superseded by the wall-clock duration window",
    },
  ],
]);

export function recordDeprecatedConfigKey(name: string, raw: string, replacement: string): void {
  configWarnings.push({ name, raw, applied: replacement, replacement });
  logger.warn("Config key deprecated", { name, raw, replacement });
}

/**
 * The venue protocol registry marks Raydium CLMM paper-only by construction;
 * a stray RAYDIUM_LIVE_ENABLED=true env flag can never resolve into a
 * live-enabled config.
 */
export function resolveRaydiumLiveEnabled(requested: boolean): boolean {
  if (!requested) return false;
  if (isLiveExecutionSupported("raydium-clmm")) return true;
  recordConfigWarning("RAYDIUM_LIVE_ENABLED", "true", "false");
  return false;
}
