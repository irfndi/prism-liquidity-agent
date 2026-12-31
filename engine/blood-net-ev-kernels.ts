/**
 * Shadow-parity Blood client for the `net-ev` entry veto kernel family
 * (`native/blood/net_ev_kernels.blood`).
 *
 * The float scorer (`engine/net-ev-entry.ts`) stays the production decision
 * maker: this wrapper projects its breakdown to integer micro-USD / basis
 * points at the edge and dispatches the integer verdict through
 * `runBloodKernelWithFallback`, which is opt-in behind
 * `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`. With neither flag
 * set, or when the worker is absent, times out or returns a malformed row, the
 * TypeScript verdict is returned unchanged — the wrapper never changes what a
 * caller decides today.
 *
 * The kernel owns the two `[net-ev]` legs exactly: the net floor
 * (`feeCaptureMicro - ilMicro - roundTripCostMicro >= minNetMicro`) and the
 * cross-multiplied fee/cost floor (`feeCaptureMicro * 10000 >=
 * roundTripCostMicro * minFeeToCostRatioBps`), failing closed to `unknown-ev`
 * on a missing or out-of-domain component.
 */
import { z } from "zod";
import { runBloodKernelWithFallback, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { scoreNetEvEntry, type NetEvScorerInput, type NetEvVerdict } from "./net-ev-entry.js";
import type { JsonValue } from "./types.js";

const FAMILY = "net-ev";
const ROW_NAME = "net-ev";
const MICRO_PER_USD = 1_000_000;
const BPS_PER_UNIT = 10_000;

type NetEvKernelOutcome = NetEvVerdict["outcome"];

export interface NetEvKernelDecision {
  readonly outcome: NetEvKernelOutcome;
  /** Quantized net EV in micro-USD; 0 when any component is unknown. */
  readonly netEvMicro: number;
}

export interface NetEvKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
  readonly warn?: ((line: string) => void) | undefined;
}

/** Kernel outcome codes shared with `native/blood/net_ev_kernels.blood`. */
const OUTCOME_NAMES: ReadonlyArray<NetEvKernelOutcome> = [
  "allow",
  "reject",
  "reject",
  "unknown-ev",
];

const decisionSchema = z
  .array(
    z.object({
      name: z.string(),
      outcome: z.number().int(),
      net_ev_micro: z.number().int(),
    }),
  )
  .length(1)
  .transform((rows): NetEvKernelDecision => {
    const row = rows[0];
    if (row === undefined || row.name !== ROW_NAME) {
      throw new Error("Blood net-ev response has no matching row");
    }
    const outcome = OUTCOME_NAMES[row.outcome];
    if (outcome === undefined) {
      throw new Error(`Blood net-ev returned unknown outcome code ${row.outcome}`);
    }
    return { outcome, netEvMicro: row.net_ev_micro };
  });

function microOf(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.round(value * MICRO_PER_USD);
}

function bpsOf(value: number): number {
  return Number.isFinite(value) ? Math.round(value * BPS_PER_UNIT) : 0;
}

interface NetEvKernelProjection {
  readonly args: JsonValue;
  readonly decision: NetEvKernelDecision;
}

/**
 * Project the float breakdown onto the kernel document. The fallback decision
 * is derived from the SAME quantized components the kernel receives, so the
 * shadow comparison is about the verdict, never about float rounding drift.
 */
function project(input: NetEvScorerInput, verdict: NetEvVerdict): NetEvKernelProjection {
  const breakdown = verdict.breakdown;
  const feeCaptureMicro = microOf(breakdown.expectedFeesUsd);
  const ilMicro = microOf(breakdown.expectedIlUsd);
  const costMicro = microOf(breakdown.roundTripCostUsd);
  const componentsKnown = feeCaptureMicro !== null && ilMicro !== null && costMicro !== null;
  const netEvMicro = componentsKnown ? feeCaptureMicro - ilMicro - costMicro : 0;
  return {
    args: {
      cases: [
        {
          name: ROW_NAME,
          fee_capture_micro: feeCaptureMicro,
          il_micro: ilMicro,
          round_trip_cost_micro: costMicro,
          min_net_micro: Math.round(
            (Number.isFinite(input.minNetUsd) ? input.minNetUsd : 0) * MICRO_PER_USD,
          ),
          min_fee_to_cost_ratio_bps: bpsOf(input.minFeeToCostRatio),
        },
      ],
    },
    decision: { outcome: verdict.outcome, netEvMicro },
  };
}

/**
 * Score one ENTER candidate through the shared shadow/fallback dispatch. The
 * returned verb and quantized net EV come from the `net-ev` kernel when it is
 * enabled and healthy, and from the TypeScript scorer otherwise.
 */
export async function evaluateNetEvEntryKernel(
  input: NetEvScorerInput,
  deps: NetEvKernelDeps = {},
): Promise<NetEvKernelDecision> {
  const verdict = scoreNetEvEntry(input);
  const projection = project(input, verdict);
  return runBloodKernelWithFallback<NetEvKernelDecision>({
    family: FAMILY,
    args: projection.args,
    schema: decisionSchema,
    fallback: () => projection.decision,
    worker: deps.worker,
    env: deps.env,
    pool: deps.pool,
    warn: deps.warn,
  });
}
