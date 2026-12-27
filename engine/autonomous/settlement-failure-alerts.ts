import * as Effect from "effect/Effect";
import type { AlertApi, EngineAlert } from "../services.js";
import type { SettlementJobRecord } from "../types.js";
import { processSettlementJobs } from "./settlement-actualization.js";
import type { SettlementProcessorInput } from "./settlement-retry.js";

interface SkippedSettlementActualization {
  readonly positionId: string;
  readonly nonDirectWithdrawnUsd: number;
  readonly groupGrossSaleUsd: number;
  readonly bookedUsd: number;
}

export function settlementFailureAlerts(
  previousStatusById: ReadonlyMap<string, SettlementJobRecord["status"]>,
  processedJobs: ReadonlyArray<SettlementJobRecord>,
  skippedActualizations: ReadonlyArray<SkippedSettlementActualization>,
): EngineAlert[] {
  const alerts: EngineAlert[] = [];
  for (const job of processedJobs) {
    if (job.status !== "terminal") continue;
    if (previousStatusById.get(job.id) === "terminal") continue;
    alerts.push({
      type: "settlement_failed",
      severity: "critical",
      message: `Settlement job terminalized for ${job.tokenMint} on ${job.poolAddress}: ${job.error ?? "unknown error"}`,
      poolAddress: job.poolAddress,
      positionId: job.positionId,
      data: {
        jobId: job.id,
        tokenMint: job.tokenMint,
        attempts: job.attempts,
        error: job.error,
      },
    });
  }
  for (const skipped of skippedActualizations) {
    alerts.push({
      type: "settlement_failed",
      severity: "critical",
      message: `Settlement actualization skipped for position ${skipped.positionId}: group sales cover too little of the withdrawn leg`,
      positionId: skipped.positionId,
      data: {
        positionId: skipped.positionId,
        nonDirectWithdrawnUsd: skipped.nonDirectWithdrawnUsd,
        groupGrossSaleUsd: skipped.groupGrossSaleUsd,
        bookedUsd: skipped.bookedUsd,
      },
    });
  }
  return alerts;
}

export function processSettlementJobsWithAlerts(
  input: SettlementProcessorInput & { readonly alertSvc: AlertApi },
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return Effect.gen(function* () {
    const previousStatusById = new Map(input.jobs.map((job) => [job.id, job.status] as const));
    const skippedActualizations: SkippedSettlementActualization[] = [];
    const processedJobs = yield* processSettlementJobs({
      ...input,
      onActualizationSkipped: (details) => skippedActualizations.push(details),
    });
    for (const alert of settlementFailureAlerts(
      previousStatusById,
      processedJobs,
      skippedActualizations,
    )) {
      yield* input.alertSvc.sendAlert(alert);
    }
    return processedJobs;
  });
}
