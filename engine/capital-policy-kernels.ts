/**
 * Blood-primary dispatch for the AX-CAP `capital-policy` integer kernel.
 *
 * The float-edge conversion stays in TypeScript (`capitalPolicyIntegerInput`
 * in `engine/capital-policy.ts`): a float policy is projected onto the integer
 * micro-USD / basis-point grid and the Blood kernel owns the arithmetic. The
 * result projects back through `capitalPolicyFromInteger`, preserving the
 * exact `status` / `binding` / `refusalCode` contract.
 *
 * Default-safe: `deriveCapitalPolicy` (the synchronous float path) is
 * untouched and remains the caller of record; this module is the additive
 * kernel-backed entry. Values off the integer grid, off/refused policies,
 * and a missing worker all fall back to the TypeScript integer oracle /
 * float path, so a kernel outage never fabricates a ticket.
 */
import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import {
  deriveCapitalPolicyInteger,
  type CapitalPolicyIntegerBinding,
  type CapitalPolicyIntegerInput,
  type CapitalPolicyIntegerRefusalCode,
  type CapitalPolicyIntegerResult,
  type CapitalPolicyIntegerStatus,
} from "./capital-policy-integer.js";
import {
  capitalPolicyFromInteger,
  capitalPolicyIntegerInput,
  deriveCapitalPolicy,
  type CapitalPolicy,
  type CapitalPolicyInput,
} from "./capital-policy.js";
import { createLogger } from "./logger.js";

const FAMILY = "capital-policy";
const logger = createLogger("capital-policy-kernels");

export interface CapitalPolicyKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const REFUSAL_CODES: ReadonlyArray<CapitalPolicyIntegerRefusalCode | null> = [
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

const STATUS_BY_CODE: Record<0 | 1 | 2, CapitalPolicyIntegerStatus> = {
  0: "off",
  1: "derived",
  2: "refused",
};

const BINDING_BY_CODE: Record<0 | 1 | 2 | 3, CapitalPolicyIntegerBinding> = {
  0: "none",
  1: "per-position-pct",
  2: "min-ticket-floor",
  3: "static-ticket-ceiling",
};

const outputRowSchema = z
  .array(
    z.object({
      name: z.string(),
      status: z.union([z.literal(0), z.literal(1), z.literal(2)]),
      binding: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
      refusal: z.number().int().min(0).max(10),
      min_ticket_floor_micro: z.number().int().nonnegative(),
      ticket_micro: z.number().int().nonnegative(),
      deployed_ceiling_micro: z.number().int().nonnegative(),
      max_positions: z.number().int().nonnegative(),
    }),
  )
  .length(1);

type OutputRow = z.infer<typeof outputRowSchema>[number];

function safeBigInt(value: number): bigint | null {
  return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
}

function resultFromRow(row: OutputRow): CapitalPolicyIntegerResult | null {
  const floor = safeBigInt(row.min_ticket_floor_micro);
  const ticket = safeBigInt(row.ticket_micro);
  const deployed = safeBigInt(row.deployed_ceiling_micro);
  const maxPositions = safeBigInt(row.max_positions);
  if (floor === null || ticket === null || deployed === null || maxPositions === null) {
    return null;
  }
  return {
    status: STATUS_BY_CODE[row.status],
    statusCode: row.status,
    binding: BINDING_BY_CODE[row.binding],
    bindingCode: row.binding,
    refusalCode: row.status === 2 ? (REFUSAL_CODES[row.refusal] ?? null) : null,
    minTicketFloorMicro: floor,
    ticketMicro: ticket,
    deployedCeilingMicro: deployed,
    maxPositions,
  };
}

type CapitalPolicyKernelCase = {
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
};

function kernelCase(input: CapitalPolicyIntegerInput): CapitalPolicyKernelCase {
  return {
    name: "policy",
    enabled: input.enabled,
    equity_micro: Number(input.equityMicro),
    per_position_bps: Number(input.perPositionBps),
    deployed_bps: Number(input.deployedBps),
    static_max_positions: Number(input.staticMaxPositions),
    static_ceiling_micro: Number(input.staticCeilingMicro),
    fixed_overhead_micro: Number(input.fixedOverheadMicro),
    overhead_multiple_bps: Number(input.overheadMultipleBps),
    prep_slippage_bps: Number(input.prepSlippageBps),
    overhead_known: input.overheadKnown,
    static_min_ticket_floor_micro: Number(input.staticMinTicketFloorMicro),
    expected_status: 0,
    expected_binding: 0,
    expected_refusal: 0,
    expected_min_ticket_floor_micro: 0,
    expected_ticket_micro: 0,
    expected_deployed_ceiling_micro: 0,
    expected_max_positions: 0,
  };
}

/** Dispatch one integer policy through the Blood `capital-policy` kernel. */
async function capitalPolicyIntegerKernel(
  input: CapitalPolicyIntegerInput,
  deps: CapitalPolicyKernelDeps = {},
): Promise<CapitalPolicyIntegerResult> {
  const outcome = await runBloodKernelPrimary({
    family: FAMILY,
    args: { cases: [kernelCase(input)] },
    schema: outputRowSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (outcome.ok) {
    const row = outcome.value[0];
    const result = row === undefined ? null : resultFromRow(row);
    if (result !== null) return result;
  } else {
    logger.debug(
      `[${FAMILY}] Blood capital-policy kernel unavailable (${outcome.code}: ${outcome.message}) — falling back to the TypeScript integer oracle`,
    );
  }
  return deriveCapitalPolicyInteger(input);
}

/**
 * Blood-backed derived capital policy: validates on the float path, projects
 * the resolved policy onto the integer grid, dispatches the Blood kernel
 * primary, and projects the result back to `CapitalPolicy`. Off/refused
 * policies, off-grid operands, and kernel outages keep the exact TypeScript
 * behavior (float path or integer oracle).
 */
export async function deriveCapitalPolicyKernel(
  input: CapitalPolicyInput,
  deps: CapitalPolicyKernelDeps = {},
): Promise<CapitalPolicy> {
  const floatPolicy = deriveCapitalPolicy(input);
  if (floatPolicy.status !== "derived") return floatPolicy;
  const integerInput = capitalPolicyIntegerInput(input, floatPolicy);
  if (integerInput === null) return floatPolicy;
  const result = await capitalPolicyIntegerKernel(integerInput, deps);
  return capitalPolicyFromInteger(floatPolicy, result);
}
