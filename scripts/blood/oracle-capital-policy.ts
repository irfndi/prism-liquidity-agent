// Shared oracle for the `capital-policy` Blood family: projects fixture JSON
// rows onto `deriveCapitalPolicyInteger` and numbers the refusal codes so the
// Blood wire output can be compared field for field.
import {
  deriveCapitalPolicyInteger,
  type CapitalPolicyIntegerInput,
  type CapitalPolicyIntegerRefusalCode,
  type CapitalPolicyIntegerResult,
} from "../../engine/capital-policy-integer.js";

/** Wire refusal code table shared with `native/blood/capital_policy_kernels.blood`. */
export const CAPITAL_POLICY_REFUSAL_CODES: ReadonlyArray<CapitalPolicyIntegerRefusalCode | null> = [
  null,
  "overhead-unknown",
  "equity-invalid",
  "overhead-invalid",
  "overhead-multiple-invalid",
  "prep-slippage-invalid",
  "percentages-invalid",
  "static-clamps-invalid",
  "static-floor-invalid",
  "ceiling-below-floor",
  "deployed-below-ticket",
];

export interface CapitalPolicyFixtureRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly equity_micro: number;
  readonly per_position_bps: number;
  readonly deployed_bps: number;
  readonly static_max_positions: number;
  readonly static_ceiling_micro: number;
  readonly fixed_overhead_micro: number;
  readonly overhead_multiple_bps: number;
  readonly prep_slippage_bps: number;
  readonly overhead_known: boolean;
  readonly static_min_ticket_floor_micro: number;
  readonly expected_status: number;
  readonly expected_binding: number;
  readonly expected_refusal: number;
  readonly expected_min_ticket_floor_micro: number;
  readonly expected_ticket_micro: number;
  readonly expected_deployed_ceiling_micro: number;
  readonly expected_max_positions: number;
}

export interface CapitalPolicyExpected {
  readonly status: number;
  readonly binding: number;
  readonly refusal: number;
  readonly minTicketFloorMicro: number;
  readonly ticketMicro: number;
  readonly deployedCeilingMicro: number;
  readonly maxPositions: number;
}

export function refusalCodeNumber(code: CapitalPolicyIntegerRefusalCode | null): number {
  if (code === null) return 0;
  const index = CAPITAL_POLICY_REFUSAL_CODES.indexOf(code);
  return index > 0 ? index : 0;
}

export function refusalCodeName(numeric: number): CapitalPolicyIntegerRefusalCode | null {
  return CAPITAL_POLICY_REFUSAL_CODES[numeric] ?? null;
}

export function integerInputOf(row: CapitalPolicyFixtureRow): CapitalPolicyIntegerInput {
  return {
    enabled: row.enabled,
    equityMicro: BigInt(row.equity_micro),
    perPositionBps: BigInt(row.per_position_bps),
    deployedBps: BigInt(row.deployed_bps),
    staticMaxPositions: BigInt(row.static_max_positions),
    staticCeilingMicro: BigInt(row.static_ceiling_micro),
    fixedOverheadMicro: BigInt(row.fixed_overhead_micro),
    overheadMultipleBps: BigInt(row.overhead_multiple_bps),
    prepSlippageBps: BigInt(row.prep_slippage_bps),
    overheadKnown: row.overhead_known,
    staticMinTicketFloorMicro: BigInt(row.static_min_ticket_floor_micro),
  };
}

export interface CapitalPolicyOracleRow {
  readonly name: string;
  readonly status: number;
  readonly binding: number;
  readonly refusal: number;
  readonly min_ticket_floor_micro: number;
  readonly ticket_micro: number;
  readonly deployed_ceiling_micro: number;
  readonly max_positions: number;
}

function safeNumber(value: bigint, label: string): number {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) {
    throw new Error(`${label} exceeds the JSON safe-integer range: ${value.toString()}`);
  }
  return numeric;
}

export function expectedOf(result: CapitalPolicyIntegerResult): CapitalPolicyExpected {
  return {
    status: result.statusCode,
    binding: result.bindingCode,
    refusal: refusalCodeNumber(result.refusalCode),
    minTicketFloorMicro: safeNumber(result.minTicketFloorMicro, "minTicketFloorMicro"),
    ticketMicro: safeNumber(result.ticketMicro, "ticketMicro"),
    deployedCeilingMicro: safeNumber(result.deployedCeilingMicro, "deployedCeilingMicro"),
    maxPositions: safeNumber(result.maxPositions, "maxPositions"),
  };
}

export function expectedOfRow(row: CapitalPolicyFixtureRow): CapitalPolicyExpected {
  return expectedOf(deriveCapitalPolicyInteger(integerInputOf(row)));
}

export function expectedOfOracleRow(row: CapitalPolicyOracleRow): CapitalPolicyExpected {
  return {
    status: row.status,
    binding: row.binding,
    refusal: row.refusal,
    minTicketFloorMicro: row.min_ticket_floor_micro,
    ticketMicro: row.ticket_micro,
    deployedCeilingMicro: row.deployed_ceiling_micro,
    maxPositions: row.max_positions,
  };
}
