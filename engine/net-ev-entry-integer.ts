/** @file Pure integer micro-USD / bps projection of the Net-EV entry verdict.
 *
 * Mirrors `net_ev_verdict` in `native/lean/PrismFormal/Kernels.lean` 1:1:
 * fail-closed `unknown-ev` when any component is unknown, invalid-config
 * rejection for a negative ratio floor, net-EV floor checked before the
 * exact integer fee/cost ratio cross-multiplication, and a zero-cost subcase
 * matching `engine/net-ev-entry.ts` (positive fees pass as infinite ratio;
 * zero fees with zero cost fail closed when the ratio floor is positive).
 *
 * Zero IO and deterministic. Inputs are integer micro-USD / bps (safe JS
 * integers); the net-EV subtraction and the ratio cross-multiplication both
 * use BigInt so there is zero IEEE-754 intermediate rounding for every safe
 * integer input. A net-EV outside the safe-integer range fails closed as
 * `invalid-config` with `netEvMicro: null`.
 *
 * Additive Lean parity oracle — `scoreNetEvEntry` in
 * `engine/net-ev-entry.ts` stays the float source of truth for callers.
 */

/** Semantic verdict of the Net-EV gate. */
export type NetEvIntegerStatus = "allow" | "reject" | "unknown-ev";

/** Machine-readable rejection reason; `"none"` unless rejected/unknown. */
export type NetEvIntegerReason =
  | "none"
  | "unknown-inputs"
  | "net-ev-below-floor"
  | "fee-to-cost-below-floor"
  | "invalid-config";

/** Exact integer inputs for the Lean `net_ev_verdict` kernel twin. */
export interface NetEvIntegerInput {
  readonly feesKnown: boolean;
  readonly ilKnown: boolean;
  readonly costKnown: boolean;
  readonly expectedFeesMicro: number;
  readonly expectedIlMicro: number;
  readonly roundTripCostMicro: number;
  readonly minNetMicro: number;
  /** Fee/cost ratio floor in bps; `<= 0` disables the leg and `< 0` is invalid. */
  readonly minFeeToCostRatioBps: number;
}

export interface NetEvIntegerResult {
  readonly status: NetEvIntegerStatus;
  readonly statusCode: 0 | 1 | 2;
  readonly rejectReason: NetEvIntegerReason;
  readonly reasonCode: 0 | 1 | 2 | 3 | 4;
  readonly netEvMicro: number | null;
}

const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

const STATUS_CODES: Record<NetEvIntegerStatus, 0 | 1 | 2> = {
  allow: 0,
  reject: 1,
  "unknown-ev": 2,
};

const REASON_CODES: Record<NetEvIntegerReason, 0 | 1 | 2 | 3 | 4> = {
  none: 0,
  "unknown-inputs": 1,
  "net-ev-below-floor": 2,
  "fee-to-cost-below-floor": 3,
  "invalid-config": 4,
};

function result(
  status: NetEvIntegerStatus,
  rejectReason: NetEvIntegerReason,
  netEvMicro: number | null,
): NetEvIntegerResult {
  return Object.freeze<NetEvIntegerResult>({
    status,
    statusCode: STATUS_CODES[status],
    rejectReason,
    reasonCode: REASON_CODES[rejectReason],
    netEvMicro,
  });
}

function ratioOk(feesMicro: number, costMicro: number, minRatioBps: number): boolean {
  if (minRatioBps <= 0) return true;
  if (feesMicro <= 0) return false;
  if (costMicro <= 0) return true;
  return BigInt(feesMicro) * 10_000n >= BigInt(costMicro) * BigInt(minRatioBps);
}

function inputsUsable(input: NetEvIntegerInput): boolean {
  return (
    input.feesKnown === true &&
    input.ilKnown === true &&
    input.costKnown === true &&
    Number.isSafeInteger(input.expectedFeesMicro) &&
    Number.isSafeInteger(input.expectedIlMicro) &&
    Number.isSafeInteger(input.roundTripCostMicro)
  );
}

function isValidConfig(input: NetEvIntegerInput): boolean {
  return (
    Number.isSafeInteger(input.minNetMicro) &&
    Number.isSafeInteger(input.minFeeToCostRatioBps) &&
    input.minFeeToCostRatioBps >= 0
  );
}

/**
 * Score one ENTER candidate with integer micro-USD / bps economics. Fails
 * closed (`unknown-ev`) whenever a component is unknown (or not a safe
 * integer); never allows invalid config or net EV under the floor.
 */
export function evaluateNetEvInteger(input: NetEvIntegerInput): NetEvIntegerResult {
  if (!inputsUsable(input)) {
    return result("unknown-ev", "unknown-inputs", null);
  }
  const netEvBig =
    BigInt(input.expectedFeesMicro) -
    BigInt(input.expectedIlMicro) -
    BigInt(input.roundTripCostMicro);
  const netEvInSafeRange = netEvBig >= MIN_SAFE_BIG && netEvBig <= MAX_SAFE_BIG;
  if (!isValidConfig(input) || !netEvInSafeRange) {
    return result("reject", "invalid-config", netEvInSafeRange ? Number(netEvBig) : null);
  }
  const netEvMicro = Number(netEvBig);
  if (netEvBig < BigInt(input.minNetMicro)) {
    return result("reject", "net-ev-below-floor", netEvMicro);
  }
  if (!ratioOk(input.expectedFeesMicro, input.roundTripCostMicro, input.minFeeToCostRatioBps)) {
    return result("reject", "fee-to-cost-below-floor", netEvMicro);
  }
  return result("allow", "none", netEvMicro);
}
