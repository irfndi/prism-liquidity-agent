/**
 * Single source of the EVM micro-canary lane defaults.
 *
 * Config load, the autonomous scheduler and the read-only CLI status surface
 * all read this object, so a missing config field can never mean three
 * different values in three places. Hard ceilings ($20 ticket / 1 slot / gas)
 * stay in `engine/venues/evm-live-guardrails.ts`, which is the execution
 * authority.
 */
export const EVM_LIVE_DEFAULTS = Object.freeze({
  scanIntervalMs: 300_000,
  maxHoldMs: 7_200_000,
  entryCooldownMs: 1_800_000,
  maxDailyEntries: 12,
  maxDailyLossUsd: 5,
  maxDailyGasUsd: 2,
  exitLossPct: 0.1,
  rangeLowerDropPct: 0.25,
  rangeUpperDropPct: 0.01,
  /** Operator-supplied native-asset USD price for gas pricing; 0 = unset. */
  nativePriceUsd: 0,
});
