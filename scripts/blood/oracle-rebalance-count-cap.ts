// Frozen oracle for the `rebalance-count-cap` Blood kernel family
// (`native/blood/rebalance_count_cap_kernels.blood`).
//
// Integer twin of `engine/rebalance-count-cap.ts`: the verdict is blocked iff
// the action code is REBALANCE (1), the cap is positive, and the lifetime
// rebalance count is at or above it. EXIT (0), ENTER (2), HOLD (3) and any
// unknown code are never blocked, so EXIT keeps its sovereignty for every
// count/cap pair.
//
// Every fixture row is recomputed on each parity run, so a stale table fails
// the gate instead of passing.

export const REBALANCE_ACTION_CODE = 1;

export interface RebalanceCountCapFixtureRow {
  readonly name: string;
  readonly action_code: number;
  readonly rebalance_count: number;
  readonly max_rebalances: number;
  readonly expected_blocked: boolean;
}

export interface RebalanceCountCapExpected {
  readonly blocked: boolean;
}

/** Mirrors `rebalanceCountCapVerdict` over already-normalized integers. */
export function expectedOfRow(row: {
  readonly action_code: number;
  readonly rebalance_count: number;
  readonly max_rebalances: number;
}): RebalanceCountCapExpected {
  return {
    blocked:
      row.action_code === REBALANCE_ACTION_CODE &&
      row.max_rebalances > 0 &&
      row.rebalance_count >= row.max_rebalances,
  };
}
