/**
 * Blood-primary `falling-knife` hysteresis for the normal-lane
 * `[falling-knife-gate]`.
 *
 * The integer-bps hysteresis kernel dispatches through the shared primary
 * entry batch regardless of the opt-in worker/shadow flags and carries no
 * TypeScript twin on the live path. Failure policy: fail CLOSED — an
 * unavailable kernel blocks the ENTER (`available: false`) while leaving the
 * trip memory untouched; a missing falling-knife check never admits a spend.
 */
import * as Effect from "effect/Effect";
import {
  fallingKnifeRequest,
  runBloodEntryBatch,
  type BloodEntryBatchDeps,
  type FallingKnifeRow,
} from "../blood-entry-kernels.js";
import { createLogger } from "../logger.js";
import { failOpenPromise } from "../promise-seam.js";
import type { FallingKnifeHysteresisVerdict } from "../falling-knife.js";

const logger = createLogger("FallingKnifeKernels");

export interface FallingKnifeGateOutcome {
  readonly available: boolean;
  readonly verdict: FallingKnifeHysteresisVerdict;
}

const FAIL_CLOSED_VERDICT: FallingKnifeHysteresisVerdict = {
  blocked: true,
  trippedAtMs: null,
  mode: "none",
  recovered: false,
};

/** Evaluate the Blood `falling-knife` hysteresis kernel for one pool. */
export function evaluateFallingKnifeHysteresisKernel(
  input: Omit<FallingKnifeRow, "name">,
  deps: BloodEntryBatchDeps = {},
): Effect.Effect<FallingKnifeGateOutcome, never> {
  const request = fallingKnifeRequest("falling-knife", [{ name: "normal-lane", ...input }]);
  return failOpenPromise(
    "cycle.falling-knife-blood",
    () => runBloodEntryBatch([request], deps),
    () => null,
  ).pipe(
    Effect.map((batch) => {
      const decision = batch === null ? undefined : request.read(batch)["normal-lane"];
      if (decision === undefined || !decision.available) {
        logger.warn(
          "Blood falling-knife kernel unavailable — failing closed (ENTER blocked, trip memory unchanged)",
        );
        return { available: false, verdict: FAIL_CLOSED_VERDICT };
      }
      return {
        available: true,
        verdict: {
          blocked: decision.blocked,
          trippedAtMs: decision.trippedAtMs,
          mode: decision.mode,
          recovered: decision.recovered,
        },
      };
    }),
  );
}
