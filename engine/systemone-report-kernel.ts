/**
 * System One report kernel wiring (`#889`): Blood-primary promotion gate for
 * the CLI report / probe surfaces. Split out of `blood-policy-kernels.ts` so
 * the default-off engine path never pulls the System One report module in.
 */
import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";
import { buildSystemOneReport, type SystemOneReportDecisions } from "./systemone-report.js";
import type { JsonValue } from "./types.js";

const logger = createLogger("blood-systemone-kernel");

export interface SystemOneReportKernelDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pool?: string | undefined;
}

function safeNonNegInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

interface SystemOnePromotionKernelInput {
  readonly total: number;
  readonly high: number;
  readonly low: number;
  readonly minSamples: number;
  readonly avgPnlLift: boolean;
  readonly positiveHighAvgPnl: boolean;
  readonly winRateNonNegative: boolean;
  readonly profitFactorLift: boolean;
  readonly calibrationAvailable: boolean;
  readonly brierBeatsBaseRate: boolean;
  readonly singleProviderModel: boolean;
}

/**
 * Worker-unavailable failure policy for the System One promotion gate, per
 * gate:
 * - `systemone_cohort_floor`: fail CONSERVATIVE with an unattainable floor
 *   (`Number.MAX_SAFE_INTEGER`), so both cohorts can never clear it and
 *   `perCohortMinSamples` stays false instead of lowering the bar.
 * - `systemone_promotion_ready`: fail CLOSED (`false`), so an unverified
 *   gate never promotes System One, matching "promote only when every check
 *   holds".
 */
const SYSTEMONE_FAILURE_DECISIONS: SystemOneReportDecisions = {
  cohortFloor: Number.MAX_SAFE_INTEGER,
  promotionReady: false,
};

const systemOneRowsSchema = z
  .array(
    z.object({
      family: z.enum(["systemone_floor", "systemone_promotion"]),
      name: z.string(),
      verdict: z.union([z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), z.boolean()]),
    }),
  )
  .transform((rows, ctx) => {
    const floorRow = rows.find((row) => row.family === "systemone_floor");
    const promotionRow = rows.find((row) => row.family === "systemone_promotion");
    if (
      floorRow === undefined ||
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- schema union carries the family-specific verdict types.
      typeof floorRow.verdict !== "number" ||
      promotionRow === undefined ||
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- schema union carries the family-specific verdict types.
      typeof promotionRow.verdict !== "boolean"
    ) {
      ctx.addIssue({
        code: "custom",
        message: "missing systemone_floor/systemone_promotion rows",
      });
      return z.NEVER;
    }
    return {
      cohortFloor: floorRow.verdict,
      promotionReady: promotionRow.verdict,
    } satisfies SystemOneReportDecisions;
  });

async function resolveSystemOneReportDecisionsKernel(
  input: {
    readonly minSamples: number;
    readonly promotion: Omit<SystemOnePromotionKernelInput, "minSamples">;
  },
  deps: SystemOneReportKernelDeps = {},
): Promise<SystemOneReportDecisions> {
  if (
    !safeNonNegInt(input.minSamples) ||
    !safeNonNegInt(input.promotion.total) ||
    !safeNonNegInt(input.promotion.high) ||
    !safeNonNegInt(input.promotion.low)
  ) {
    logger.warn(
      "[systemone] promotion gate received non-integer input — fail-closed: promotion not ready, cohort floor unattainable",
    );
    return SYSTEMONE_FAILURE_DECISIONS;
  }
  const args: JsonValue = {
    floor: [
      {
        name: "report-floor",
        min_samples: input.minSamples,
        expected_floor: 0,
      },
    ],
    promotion: [
      {
        name: "report-promotion",
        total: input.promotion.total,
        high: input.promotion.high,
        low: input.promotion.low,
        min_samples: input.minSamples,
        avg_lift: input.promotion.avgPnlLift,
        high_avg_pos: input.promotion.positiveHighAvgPnl,
        win_rate_nonneg: input.promotion.winRateNonNegative,
        pf_lift: input.promotion.profitFactorLift,
        calibration: input.promotion.calibrationAvailable,
        brier_beats: input.promotion.brierBeatsBaseRate,
        single_provider: input.promotion.singleProviderModel,
        expected_ready: false,
      },
    ],
  };
  const outcome = await runBloodKernelPrimary<SystemOneReportDecisions>({
    family: "systemone",
    args,
    schema: systemOneRowsSchema,
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[systemone] Blood promotion gate unavailable (${outcome.code}: ${outcome.message}) — fail-closed: promotion not ready, cohort floor unattainable`,
    );
    return SYSTEMONE_FAILURE_DECISIONS;
  }
  return outcome.value;
}

export async function buildSystemOneReportKernel(
  rows: Parameters<typeof buildSystemOneReport>[0],
  options: Parameters<typeof buildSystemOneReport>[1],
  deps: SystemOneReportKernelDeps = {},
): Promise<ReturnType<typeof buildSystemOneReport>> {
  let captured: SystemOnePromotionKernelInput | null = null;
  buildSystemOneReport(
    rows,
    {
      ...options,
      capturePromotionInputs: (input) => {
        captured = input;
      },
    },
    SYSTEMONE_FAILURE_DECISIONS,
  );
  if (captured === null) return buildSystemOneReport(rows, options, SYSTEMONE_FAILURE_DECISIONS);
  // SAFETY: the sync capture callback wrote captured when it was non-null; the check above proves it.
  const input = captured as SystemOnePromotionKernelInput;
  const decisions = await resolveSystemOneReportDecisionsKernel(
    {
      minSamples: input.minSamples,
      promotion: {
        total: input.total,
        high: input.high,
        low: input.low,
        avgPnlLift: input.avgPnlLift,
        positiveHighAvgPnl: input.positiveHighAvgPnl,
        winRateNonNegative: input.winRateNonNegative,
        profitFactorLift: input.profitFactorLift,
        calibrationAvailable: input.calibrationAvailable,
        brierBeatsBaseRate: input.brierBeatsBaseRate,
        singleProviderModel: input.singleProviderModel,
      },
    },
    deps,
  );
  return buildSystemOneReport(rows, options, decisions);
}
