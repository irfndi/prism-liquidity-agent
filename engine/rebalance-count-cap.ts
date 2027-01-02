/**
 * Lifetime per-position rebalance-count cap (`MAX_REBALANCES_PER_POSITION`,
 * default `0` = off).
 *
 * The cap answers one question: has this position already been reshaped as
 * many times as the operator allows over its whole life? Rebalances are not
 * free — each one pays swap/spread cost, a tx fee and crystallizes whatever
 * the range move locks in — and a position that keeps chasing the active bin
 * can bleed more than it earns. The count is a PURE projection of the
 * existing append-only ledger: every executed rebalance writes one
 * `position_events` row with `event = 'REBALANCE'`, so lifetime rebalances
 * (one per executed reshape, both live and paper) are counted with no schema
 * change and no parallel counter that could drift from the ledger.
 *
 * Exit sovereignty: ONLY a `REBALANCE` can ever be blocked. `EXIT`, `ENTER`
 * and `HOLD` return `blocked: false` for every count/cap combination — a
 * position at its cap must always still be closeable, and `EXIT` is approved
 * ahead of this gate in `evaluateRisk` anyway.
 *
 * Unknown inputs fail OPEN: an absent/unreadable ledger count or a disabled
 * cap leaves the decision unchanged. Blocking position management on a read
 * failure would strand capital (the same reason the count is read lazily,
 * only while the cap is armed).
 *
 * Integer twins (must agree exactly):
 * - Lean: `rebalance_count_cap_blocked` in `native/lean/PrismFormal/Kernels.lean`
 *   (laws in `Laws.lean`)
 * - Blood: `rebalance_count_cap_kernels.blood` family `rebalance-count-cap`
 * - fixture parity: `native/blood/fixtures/rebalance-count-cap-cases.json`
 */

/** Audit tag carried by the REBALANCE rejection reason and audit row. */
export const REBALANCE_COUNT_CAP_TAG = "[max-rebalances]";

/**
 * Action codes shared with the Lean/Blood kernels: a Nat, because the integer
 * kernels have no string type. `REBALANCE` is the only blockable action; every
 * other code (including an unknown one projected to `NONE`) is exempt.
 */
const REBALANCE_COUNT_CAP_ACTION_CODES = {
  EXIT: 0,
  REBALANCE: 1,
  ENTER: 2,
  HOLD: 3,
} as const;

/** Code for an action the kernels should never treat as REBALANCE. */
const REBALANCE_COUNT_CAP_ACTION_NONE = 255;

/** Nat action code for a decision action string (unknown -> NONE). */
function rebalanceCountCapActionCode(action: string): number {
  switch (action) {
    case "EXIT":
      return REBALANCE_COUNT_CAP_ACTION_CODES.EXIT;
    case "REBALANCE":
      return REBALANCE_COUNT_CAP_ACTION_CODES.REBALANCE;
    case "ENTER":
      return REBALANCE_COUNT_CAP_ACTION_CODES.ENTER;
    case "HOLD":
      return REBALANCE_COUNT_CAP_ACTION_CODES.HOLD;
    default:
      return REBALANCE_COUNT_CAP_ACTION_NONE;
  }
}

/**
 * Non-negative integer projection shared by the cap and the count: a
 * non-finite, negative or absent value reads as 0 (`0` cap = off, `0` count =
 * no recorded rebalances). Fractions floor — a count is a whole number of
 * ledger rows, so a fractional input can only come from a malformed override.
 */
export function normalizeRebalanceCounter(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/** Lifetime executed rebalances recorded for one position (REBALANCE rows). */
export function countLifetimeRebalances(events: ReadonlyArray<{ readonly event: string }>): number {
  let count = 0;
  for (const event of events) {
    if (event.event === "REBALANCE") count += 1;
  }
  return count;
}

export interface RebalanceCountCapInput {
  /** Decision action (`REBALANCE` is the only blockable one). */
  readonly action: string;
  /** Lifetime REBALANCE events recorded for the target position. */
  readonly rebalanceCount: number | null | undefined;
  /** `MAX_REBALANCES_PER_POSITION`; `0` disables the cap. */
  readonly maxRebalances: number | null | undefined;
}

export interface RebalanceCountCapVerdict {
  readonly blocked: boolean;
  /** Nat action code projected for the integer kernels. */
  readonly actionCode: number;
  /** Normalized lifetime rebalance count. */
  readonly rebalanceCount: number;
  /** Normalized cap (`0` = off). */
  readonly maxRebalances: number;
  /** Audit/risk reason when blocked; null otherwise. */
  readonly reason: string | null;
}

/** Audit text for a cap-blocked REBALANCE. */
export function rebalanceCountCapReason(rebalanceCount: number, maxRebalances: number): string {
  return (
    `${REBALANCE_COUNT_CAP_TAG} position has ${rebalanceCount} lifetime rebalances at ` +
    `MAX_REBALANCES_PER_POSITION ${maxRebalances} — REBALANCE skipped ` +
    "(lifetime rebalance cap; EXIT and fee claims are unaffected)"
  );
}

/**
 * Cap verdict: blocked iff the action is REBALANCE, the configured cap is
 * positive, and the lifetime count has reached it. Never blocked for EXIT (or
 * any other action) and never blocked while the cap is 0 — the default-off
 * law, mirrored in `Laws.lean` and the Blood kernel.
 */
export function rebalanceCountCapVerdict(input: RebalanceCountCapInput): RebalanceCountCapVerdict {
  const actionCode = rebalanceCountCapActionCode(input.action);
  const rebalanceCount = normalizeRebalanceCounter(input.rebalanceCount);
  const maxRebalances = normalizeRebalanceCounter(input.maxRebalances);
  const blocked =
    actionCode === REBALANCE_COUNT_CAP_ACTION_CODES.REBALANCE &&
    maxRebalances > 0 &&
    rebalanceCount >= maxRebalances;
  return {
    blocked,
    actionCode,
    rebalanceCount,
    maxRebalances,
    reason: blocked ? rebalanceCountCapReason(rebalanceCount, maxRebalances) : null,
  };
}
