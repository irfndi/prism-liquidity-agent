import { createLogger } from "../logger.js";
import { isLiveExecutionSupported } from "../venues/registry.js";

const logger = createLogger("ConfigService");

/**
 * Config warning/clamp policy shared by the loader and the pure parsers.
 * Kept free of Effect context so both `config-service.ts` and
 * `config/parse.ts` can record overrides without a service dependency.
 */

/** One structured record per config value the loader had to override
 *  (garbage, out-of-bounds clamp, inverted band, stale credential). */
export interface ConfigWarning {
  readonly name: string;
  readonly raw: string;
  readonly applied: string;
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
