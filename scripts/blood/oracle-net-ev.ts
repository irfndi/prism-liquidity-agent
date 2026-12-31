// Shared oracle for the `net-ev` Blood family (`native/blood/net_ev_kernels.blood`).
//
// The integer verdict is the exact twin of the `[net-ev]` legs in
// `engine/net-ev-entry.ts`: the float edge in that module derives the three
// component USD figures, quantizes them to micro-USD, and this oracle decides
// the verdict over those integers. Every value is computed in BigInt so the
// oracle never rounds the way the kernel never rounds.

/** Largest micro-USD component / floor the kernel accepts (domain bound). */
export const NET_EV_MAX_MICRO = 1_000_000_000_000;
/** Largest fee/cost ratio floor in basis points (10000 = 1.0). */
export const NET_EV_MAX_RATIO_BPS = 1_000_000;
const BPS_UNIT = 10_000n;

export const NET_EV_OUTCOME_ALLOW = 0;
export const NET_EV_OUTCOME_REJECT_NET = 1;
export const NET_EV_OUTCOME_REJECT_RATIO = 2;
export const NET_EV_OUTCOME_UNKNOWN = 3;

export interface NetEvFixtureRow {
  readonly name: string;
  readonly fee_capture_micro: number | null;
  readonly il_micro: number | null;
  readonly round_trip_cost_micro: number | null;
  readonly min_net_micro: number;
  readonly min_fee_to_cost_ratio_bps: number;
  readonly expected_outcome: number;
  readonly expected_net_ev_micro: number;
}

export interface NetEvOracleRow {
  readonly name: string;
  readonly outcome: number;
  readonly net_ev_micro: number;
}

export interface NetEvExpected {
  readonly outcome: number;
  readonly netEvMicro: number;
}

interface NetEvInputs {
  readonly fee_capture_micro: number | null;
  readonly il_micro: number | null;
  readonly round_trip_cost_micro: number | null;
  readonly min_net_micro: number;
  readonly min_fee_to_cost_ratio_bps: number;
}

function knownMicro(value: number | null): bigint | null {
  if (value === null || !Number.isInteger(value)) return null;
  if (value < 0 || value > NET_EV_MAX_MICRO) return null;
  return BigInt(value);
}

function safeNumber(value: bigint): number {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) {
    throw new Error(`net-ev value exceeds the JSON safe-integer range: ${value.toString()}`);
  }
  return numeric;
}

export function expectedOf(input: NetEvInputs): NetEvExpected {
  const fees = knownMicro(input.fee_capture_micro);
  const il = knownMicro(input.il_micro);
  const cost = knownMicro(input.round_trip_cost_micro);
  if (fees === null || il === null || cost === null) {
    return { outcome: NET_EV_OUTCOME_UNKNOWN, netEvMicro: 0 };
  }
  const netEvMicro = fees - il - cost;
  const ratio = BigInt(input.min_fee_to_cost_ratio_bps);
  if (input.min_fee_to_cost_ratio_bps > NET_EV_MAX_RATIO_BPS) {
    return { outcome: NET_EV_OUTCOME_UNKNOWN, netEvMicro: safeNumber(netEvMicro) };
  }
  let outcome = NET_EV_OUTCOME_ALLOW;
  if (netEvMicro < BigInt(input.min_net_micro)) {
    outcome = NET_EV_OUTCOME_REJECT_NET;
  } else if (ratio > 0n) {
    const passes = cost > 0n ? fees * BPS_UNIT >= cost * ratio : fees > 0n;
    if (!passes) outcome = NET_EV_OUTCOME_REJECT_RATIO;
  }
  return { outcome, netEvMicro: safeNumber(netEvMicro) };
}

export function expectedOfRow(row: NetEvFixtureRow): NetEvExpected {
  return expectedOf(row);
}

export function expectedOfOracleRow(row: NetEvOracleRow): NetEvExpected {
  return { outcome: row.outcome, netEvMicro: row.net_ev_micro };
}
