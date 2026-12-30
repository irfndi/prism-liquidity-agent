/** @file Pure integer micro-USD projection of the AX-CAP derived capital policy.
 *
 * Mirrors `derive_capital_policy` in `native/lean/PrismFormal/Kernels.lean` 1:1:
 * ceiling division for the floor, floor division for percentages, fail-closed
 * refusals, and the static minimum ticket floor folded into the effective floor
 * (`staticMinTicketFloorMicro >= 0`, negative refuses; the static floor can
 * only raise the overhead floor, never lower it).
 *
 * Additive oracle for the Lean/Blood parity boundary — `deriveCapitalPolicy`
 * in `engine/capital-policy.ts` stays the float source of truth for callers.
 */

/** Semantic status of the derived integer policy (wire code in `statusCode`). */
export type CapitalPolicyIntegerStatus = "off" | "derived" | "refused";

/** Which clamp produced the ticket (wire code in `bindingCode`). */
export type CapitalPolicyIntegerBinding =
  | "none"
  | "per-position-pct"
  | "min-ticket-floor"
  | "static-ticket-ceiling";

/** Machine-readable refusal reason; `null` unless `status === "refused"`. */
export type CapitalPolicyIntegerRefusalCode =
  | "equity-invalid"
  | "overhead-unknown"
  | "overhead-invalid"
  | "overhead-multiple-invalid"
  | "prep-slippage-invalid"
  | "percentages-invalid"
  | "static-clamps-invalid"
  | "static-floor-invalid"
  | "ceiling-below-floor"
  | "deployed-below-ticket";

/** Exact integer inputs for the Lean `derive_capital_policy` kernel twin. */
export interface CapitalPolicyIntegerInput {
  readonly enabled: boolean;
  readonly equityMicro: bigint;
  readonly perPositionBps: bigint;
  readonly deployedBps: bigint;
  readonly staticMaxPositions: bigint;
  readonly staticCeilingMicro: bigint;
  readonly fixedOverheadMicro: bigint;
  readonly overheadMultipleBps: bigint;
  readonly prepSlippageBps: bigint;
  readonly overheadKnown: boolean;
  /** Static dust/min-ticket floor; must be `>= 0` (negative refuses). */
  readonly staticMinTicketFloorMicro: bigint;
}

/**
 * Integer micro-USD projection of the derived policy. `status` / `binding` /
 * `refusalCode` are the named semantic contract; `statusCode` / `bindingCode`
 * are the wire codes the Lean probe returns (0 = off, 1 = derived, 2 = refused;
 * 0 = none, 1 = per-position-pct, 2 = min-ticket-floor, 3 = static-ticket-ceiling).
 * Every call returns a fresh frozen object.
 */
export interface CapitalPolicyIntegerResult {
  readonly status: CapitalPolicyIntegerStatus;
  readonly statusCode: 0 | 1 | 2;
  readonly binding: CapitalPolicyIntegerBinding;
  readonly bindingCode: 0 | 1 | 2 | 3;
  readonly refusalCode: CapitalPolicyIntegerRefusalCode | null;
  readonly minTicketFloorMicro: bigint;
  readonly ticketMicro: bigint;
  readonly deployedCeilingMicro: bigint;
  readonly maxPositions: bigint;
}

function ceilDivNat(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function isPositiveBps(value: bigint): boolean {
  return value > 0n && value <= 10000n;
}

/** First failing base-input validation leg, or `null` when usable. */
function invalidBaseInputCode(
  input: CapitalPolicyIntegerInput,
): CapitalPolicyIntegerRefusalCode | null {
  if (!input.overheadKnown) return "overhead-unknown";
  if (input.equityMicro <= 0n) return "equity-invalid";
  if (input.fixedOverheadMicro <= 0n) return "overhead-invalid";
  if (input.overheadMultipleBps <= 0n) return "overhead-multiple-invalid";
  if (input.prepSlippageBps < 0n || input.prepSlippageBps >= 10000n) {
    return "prep-slippage-invalid";
  }
  return null;
}

/** First failing percentage/clamp validation leg, or `null` when usable. */
function invalidLimitInputCode(
  input: CapitalPolicyIntegerInput,
): CapitalPolicyIntegerRefusalCode | null {
  if (
    !isPositiveBps(input.perPositionBps) ||
    !isPositiveBps(input.deployedBps) ||
    input.perPositionBps > input.deployedBps
  ) {
    return "percentages-invalid";
  }
  if (input.staticMaxPositions < 1n || input.staticCeilingMicro <= 0n) {
    return "static-clamps-invalid";
  }
  if (input.staticMinTicketFloorMicro < 0n) return "static-floor-invalid";
  return null;
}

/** First failing validation leg, or `null` when every input is usable. */
function invalidInputCode(
  input: CapitalPolicyIntegerInput,
): CapitalPolicyIntegerRefusalCode | null {
  return invalidBaseInputCode(input) ?? invalidLimitInputCode(input);
}

function capitalPolicyIntegerOff(): CapitalPolicyIntegerResult {
  return Object.freeze<CapitalPolicyIntegerResult>({
    status: "off",
    statusCode: 0,
    binding: "none",
    bindingCode: 0,
    refusalCode: null,
    minTicketFloorMicro: 0n,
    ticketMicro: 0n,
    deployedCeilingMicro: 0n,
    maxPositions: 0n,
  });
}

function capitalPolicyIntegerRefused(
  refusalCode: CapitalPolicyIntegerRefusalCode,
): CapitalPolicyIntegerResult {
  return Object.freeze<CapitalPolicyIntegerResult>({
    status: "refused",
    statusCode: 2,
    binding: "none",
    bindingCode: 0,
    refusalCode,
    minTicketFloorMicro: 0n,
    ticketMicro: 0n,
    deployedCeilingMicro: 0n,
    maxPositions: 0n,
  });
}

function clampTicket(rawTicketMicro: bigint, floorMicro: bigint, ceilingMicro: bigint): bigint {
  if (rawTicketMicro < floorMicro) return floorMicro;
  if (rawTicketMicro > ceilingMicro) return ceilingMicro;
  return rawTicketMicro;
}

function clampMaxPositions(deployed: bigint, ticket: bigint, staticMax: bigint): bigint {
  const raw = deployed / ticket;
  if (raw < 1n) return 1n;
  if (raw > staticMax) return staticMax;
  return raw;
}

function capitalPolicyBindingCode(
  rawTicketMicro: bigint,
  floorMicro: bigint,
  ceilingMicro: bigint,
): 1 | 2 | 3 {
  if (rawTicketMicro < floorMicro) return 2;
  if (rawTicketMicro > ceilingMicro) return 3;
  return 1;
}

function bindingName(code: 1 | 2 | 3): CapitalPolicyIntegerBinding {
  if (code === 2) return "min-ticket-floor";
  if (code === 3) return "static-ticket-ceiling";
  return "per-position-pct";
}

export function deriveCapitalPolicyInteger(
  input: CapitalPolicyIntegerInput,
): CapitalPolicyIntegerResult {
  if (!input.enabled) return capitalPolicyIntegerOff();
  const invalid = invalidInputCode(input);
  if (invalid !== null) return capitalPolicyIntegerRefused(invalid);
  const overheadFloorMicro = ceilDivNat(
    input.fixedOverheadMicro * input.overheadMultipleBps,
    10000n - input.prepSlippageBps,
  );
  const minTicketFloorMicro =
    input.staticMinTicketFloorMicro > overheadFloorMicro
      ? input.staticMinTicketFloorMicro
      : overheadFloorMicro;
  if (input.staticCeilingMicro < minTicketFloorMicro) {
    return capitalPolicyIntegerRefused("ceiling-below-floor");
  }
  const rawTicketMicro = (input.equityMicro * input.perPositionBps) / 10000n;
  const ticketMicro = clampTicket(rawTicketMicro, minTicketFloorMicro, input.staticCeilingMicro);
  const deployedCeilingMicro = (input.equityMicro * input.deployedBps) / 10000n;
  if (deployedCeilingMicro < ticketMicro) {
    return capitalPolicyIntegerRefused("deployed-below-ticket");
  }
  const bindingCode = capitalPolicyBindingCode(
    rawTicketMicro,
    minTicketFloorMicro,
    input.staticCeilingMicro,
  );
  return Object.freeze<CapitalPolicyIntegerResult>({
    status: "derived",
    statusCode: 1,
    binding: bindingName(bindingCode),
    bindingCode,
    refusalCode: null,
    minTicketFloorMicro,
    ticketMicro,
    deployedCeilingMicro,
    maxPositions: clampMaxPositions(deployedCeilingMicro, ticketMicro, input.staticMaxPositions),
  });
}
