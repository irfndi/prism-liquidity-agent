/**
 * Blood-primary dispatch for the `market-stage` ENTER posture kernel family
 * (`market_stage_entry_action`, `market_stage_blocks_enter`,
 * `market_stage_fee_floor_mult_bps`, `market_stage_size_mult_bps`).
 *
 * The posture kernels dispatch through the shared primary batch path
 * (`runBloodKernelBatchPrimary`) regardless of the opt-in worker/shadow flags
 * and carry no TypeScript twin on the live path. The stage classifier
 * (`engine/market-stage.ts`, SOL SMA / fee-altitude / herding / crash float
 * analysis) stays TypeScript; the host projects its stage to the integer
 * stage code and the configured multipliers to integer basis points at this
 * ingestion edge.
 *
 * Failure policy: fail OPEN to the documented no-opinion posture
 * (`action: "none"`, `blockEnter: false`, multipliers 1). The posture is an
 * opt-in, ENTER-only overlay whose classifier already fails open to `unknown`
 * on missing inputs; an unavailable kernel must never block or shrink an
 * ENTER it cannot classify, and it never touches EXIT/REBALANCE.
 */
import { z } from "zod";
import {
  BloodKernelWorkerError,
  runBloodKernelBatchPrimary,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import {
  DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT,
  DEFAULT_MARKET_STAGE_THIN_SIZE_MULT,
  type MarketStagePolicyDecision,
  type MarketStagePolicyInput,
} from "./market-stage-policy.js";
import type { JsonValue } from "./types.js";

const FAMILY = "market-stage";
const ROW_NAME = "market-stage-posture";
const logger = createLogger("blood-market-stage-kernels");

export interface MarketStageKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** Kernel stage codes shared with the Lean twin: 0 unknown, 1 growth, 2 reversal, 3 thin, 4 crash. */
const STAGE_CODES: Readonly<Record<MarketStagePolicyInput["stage"], number>> = {
  unknown: 0,
  growth: 1,
  reversal: 2,
  thin: 3,
  crash: 4,
};

function actionFromCode(code: number): MarketStagePolicyDecision["action"] | null {
  if (code === 0) return "none";
  if (code === 1) return "throttle";
  if (code === 2) return "block";
  return null;
}

/** Documented fail-open posture used when the primary kernel cannot answer. */
const NO_OPINION: MarketStagePolicyDecision = {
  action: "none",
  blockEnter: false,
  feeFloorMult: 1,
  sizeMult: 1,
};

const rowSchema = z
  .array(
    z.object({
      name: z.string(),
      action: z.number().int().nonnegative(),
      blocks_enter: z.boolean(),
      fee_floor_mult_bps: z.number().int().nonnegative(),
      size_mult_bps: z.number().int().nonnegative(),
    }),
  )
  .length(1)
  .transform((rows) => {
    const row = rows[0];
    if (row === undefined || row.name !== ROW_NAME) {
      throw new Error("Blood market-stage response has no matching row");
    }
    const action = actionFromCode(row.action);
    if (action === null) {
      throw new Error(`Blood market-stage returned unknown action code ${row.action}`);
    }
    return {
      action,
      blockEnter: row.blocks_enter,
      feeFloorMult: row.fee_floor_mult_bps / 10_000,
      sizeMult: row.size_mult_bps / 10_000,
    } satisfies MarketStagePolicyDecision;
  });

function bpsProjection(value: number | undefined, fallback: number): number | null {
  const resolved = value === undefined || !Number.isFinite(value) ? fallback : value;
  const bps = Math.round(resolved * 10_000);
  if (!Number.isSafeInteger(bps)) return null;
  return bps < 0 ? 0 : bps;
}

function marketStageArgs(input: MarketStagePolicyInput): JsonValue | null {
  const stageCode = STAGE_CODES[input.stage];
  if (stageCode === undefined) return null;
  const feeFloorBps = bpsProjection(input.feeFloorMult, DEFAULT_MARKET_STAGE_THIN_FEE_FLOOR_MULT);
  const sizeBps = bpsProjection(input.sizeMult, DEFAULT_MARKET_STAGE_THIN_SIZE_MULT);
  if (feeFloorBps === null || sizeBps === null) return null;
  return {
    cases: [
      {
        name: ROW_NAME,
        enabled: input.enabled,
        stage: input.stage,
        stage_code: stageCode,
        fee_floor_mult_bps: feeFloorBps,
        size_mult_bps: sizeBps,
        expected_action: 0,
        expected_blocks_enter: false,
        expected_fee_floor_mult_bps: 0,
        expected_size_mult_bps: 0,
      },
    ],
  };
}

/**
 * Resolve the ENTER-only market-stage posture through the Blood `market-stage`
 * kernel. Disabled/unknown/growth/reversal stages resolve to the no-opinion
 * decision inside the kernel; crash blocks ENTER, thin throttles with clamped
 * multipliers. Worker failures and out-of-grid projections fail OPEN to the
 * no-opinion posture.
 */
export async function resolveMarketStageEntryPolicyKernel(
  input: MarketStagePolicyInput,
  deps: MarketStageKernelDeps = {},
): Promise<MarketStagePolicyDecision> {
  const args = marketStageArgs(input);
  if (args === null) {
    logger.warn(
      `[${FAMILY}] market-stage input outside the integer bps grid — applying the fail-open posture`,
    );
    return NO_OPINION;
  }
  try {
    const [decision] = await runBloodKernelBatchPrimary(
      [{ family: FAMILY, args, schema: rowSchema }] as const,
      { worker: deps.worker, env: deps.env },
    );
    return decision;
  } catch (error) {
    const code = error instanceof BloodKernelWorkerError ? error.code : "worker_crashed";
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[${FAMILY}] Blood market-stage kernel unavailable (${code}: ${message}) — applying the fail-open posture`,
    );
    return NO_OPINION;
  }
}
