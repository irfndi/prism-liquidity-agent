/**
 * Tier 1 derived policy helpers (`docs/config-layers.md` §3).
 *
 * Each helper is a pure, integer-exact formula over Tier 0 switches with a
 * static fallback. Callers apply it only when no explicit layer set the key,
 * so an operator override always wins.
 */

/** Provenance rule id for T1-2 (derived min-ticket percentage floor). */
export const MIN_TICKET_PCT_RULE = "T1-2";

/** Provenance formula string for T1-2. */
export const MIN_TICKET_PCT_FORMULA =
  "max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity * 0.001); default MIN_ENTRY_SIZE_PCT = 0.001";

/**
 * Derived equity-share floor for `MIN_ENTRY_SIZE_PCT` when Tier 0 is active
 * (`prism.toml` present) and the operator did not pin the key. The loader's
 * legacy default stays 0 (off) so profiles without Tier 0 are byte-identical.
 */
const DERIVED_MIN_ENTRY_SIZE_PCT = 0.001;

/**
 * `MIN_ENTRY_SIZE_PCT` for an unset operator value: 0.001 of equity when Tier 0
 * is active, else the loader's 0 (off) static fallback.
 */
export function deriveMinEntrySizePct(tier0Active: boolean): number {
  return tier0Active ? DERIVED_MIN_ENTRY_SIZE_PCT : 0;
}

/** Provenance rule id for T1-7 (two-venue sizing and ladder topology). */
export const LADDER_SLOTS_RULE = "T1-7";

/** Provenance formula string for T1-7. */
export const LADDER_SLOTS_FORMULA = "max(operator_value, lanes.ladder ? 2 : 1)";

/**
 * `MAX_POSITIONS_PER_POOL` for an unset operator value: two ladder legs when
 * `lanes.ladder` is on, else the loader's one-slot static fallback.
 */
export function deriveLadderSlots(ladderEnabled: boolean): number {
  return ladderEnabled ? 2 : 1;
}

/**
 * Effective per-pool slot cap shared by the gate owners: an explicit config
 * value wins, otherwise the T1-7 fallback applies (2 with the ladder on, the
 * loader's 1-slot default with it off).
 */
export function effectiveMaxPositionsPerPool(
  configured: number | undefined,
  ladderEnabled: boolean,
): number {
  return configured ?? deriveLadderSlots(ladderEnabled);
}
