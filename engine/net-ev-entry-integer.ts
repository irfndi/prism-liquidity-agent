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

/**
 * Discriminated Net-EV integer verdict — illegal status/reason pairings are
 * unrepresentable at compile time. Literals mirror the Lean `net_ev_verdict`
 * kernel vocabulary; `*Code` fields are wire-only probe tags for
 * `prism-kernels` parity.
 *
 * `netEvMicro` is `null` only for `unknown-ev` (missing/non-safe inputs) or
 * `invalid-config` when the exact BigInt net-EV overflows JS safe-integer range.
 */
export type NetEvIntegerResult =
  | {
      readonly status: "allow";
      readonly statusCode: 0;
      readonly rejectReason: "none";
      readonly reasonCode: 0;
      readonly netEvMicro: number;
    }
  | {
      readonly status: "unknown-ev";
      readonly statusCode: 2;
      readonly rejectReason: "unknown-inputs";
      readonly reasonCode: 1;
      readonly netEvMicro: null;
    }
  | {
      readonly status: "reject";
      readonly statusCode: 1;
      readonly rejectReason: "net-ev-below-floor";
      readonly reasonCode: 2;
      readonly netEvMicro: number;
    }
  | {
      readonly status: "reject";
      readonly statusCode: 1;
      readonly rejectReason: "fee-to-cost-below-floor";
      readonly reasonCode: 3;
      readonly netEvMicro: number;
    }
  | {
      readonly status: "reject";
      readonly statusCode: 1;
      readonly rejectReason: "invalid-config";
      readonly reasonCode: 4;
      /** Null when the exact BigInt net-EV falls outside JS safe-integer range. */
      readonly netEvMicro: number | null;
    };

const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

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
    return Object.freeze({
      status: "unknown-ev" as const,
      statusCode: 2 as const,
      rejectReason: "unknown-inputs" as const,
      reasonCode: 1 as const,
      netEvMicro: null,
    });
  }
  const netEvBig =
    BigInt(input.expectedFeesMicro) -
    BigInt(input.expectedIlMicro) -
    BigInt(input.roundTripCostMicro);
  const netEvInSafeRange = netEvBig >= MIN_SAFE_BIG && netEvBig <= MAX_SAFE_BIG;
  if (!isValidConfig(input) || !netEvInSafeRange) {
    return Object.freeze({
      status: "reject" as const,
      statusCode: 1 as const,
      rejectReason: "invalid-config" as const,
      reasonCode: 4 as const,
      netEvMicro: netEvInSafeRange ? Number(netEvBig) : null,
    });
  }
  const netEvMicro = Number(netEvBig);
  if (netEvBig < BigInt(input.minNetMicro)) {
    return Object.freeze({
      status: "reject" as const,
      statusCode: 1 as const,
      rejectReason: "net-ev-below-floor" as const,
      reasonCode: 2 as const,
      netEvMicro,
    });
  }
  if (!ratioOk(input.expectedFeesMicro, input.roundTripCostMicro, input.minFeeToCostRatioBps)) {
    return Object.freeze({
      status: "reject" as const,
      statusCode: 1 as const,
      rejectReason: "fee-to-cost-below-floor" as const,
      reasonCode: 3 as const,
      netEvMicro,
    });
  }
  return Object.freeze({
    status: "allow" as const,
    statusCode: 0 as const,
    rejectReason: "none" as const,
    reasonCode: 0 as const,
    netEvMicro,
  });
}
