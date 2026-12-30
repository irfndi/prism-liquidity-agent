/**
 * Shared effective min-ticket check. Used by the finalized ENTER tail and by
 * rotation challenger checks so both read the exact same floor inputs: dust
 * floor, configured USD & equity-pct minimums, and capital-policy minimum
 * ticket.
 *
 * The ticket-sizing Blood kernel is PRIMARY here (no TypeScript oracle
 * fallback): the worker is dispatched regardless of `PRISM_BLOOD_KERNEL_WORKER`
 * and any worker-absent/error/malformed response applies the documented
 * worker-unavailable failure policy (`minTicketFailurePolicy`). Only an off-ppm-grid
 * `MIN_ENTRY_SIZE_PCT` — an input the integer kernel cannot represent exactly —
 * stays on the TypeScript path.
 */
import type { MinTicketFloorInput } from "../entry-sizing.js";
import {
  minTicketFailurePolicy,
  minTicketRequest,
  runBloodEntryBatch,
  type BloodEntryBatchDeps,
} from "../blood-entry-kernels.js";
import { compareUsdMicroTimes, usdMicroLessThan, usdToMicroUsd } from "../fixed-usd.js";
import { failOpenPromise } from "../promise-seam.js";
import * as Effect from "effect/Effect";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { capitalPolicyFor, entryFloorUsd } from "./runtime-capital.js";

type MinTicketRuntime = Pick<
  LiveProgramRuntime,
  "config" | "entrySolPriceUsd" | "liveCycleSolPriceUsd"
>;
type MinTicketFrame = Pick<LivePoolFrame, "portfolioValueUsd" | "poolAddress">;

function minTicketInputFor(rt: MinTicketRuntime, frame: MinTicketFrame): MinTicketFloorInput {
  return {
    entrySizeFloorUsd: entryFloorUsd(rt),
    minEntrySizeUsd: rt.config.minEntrySizeUsd,
    minEntrySizePct: rt.config.minEntrySizePct,
    equityUsd: frame.portfolioValueUsd,
    extraFloorUsd: capitalPolicyFor(rt, frame.portfolioValueUsd).minTicketUsd,
  };
}

function pctOnPpmGrid(pct: number | null | undefined): boolean {
  if (pct === null || pct === undefined || !Number.isFinite(pct) || pct <= 0) return true;
  return Number.isInteger(pct * 1_000_000);
}

function nonNegativeFinite(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Off-ppm-grid `MIN_ENTRY_SIZE_PCT` fallback: the kernel represents the
 * percentage as integer ppm, so a decimal percentage off that grid keeps the
 * exact cross-multiplied compare on the TypeScript side (no regression for
 * non-integer-exact production inputs).
 */
// oxlint-disable-next-line complexity -- off-ppm-grid exact fallback mirrors the kernel's fixed-floor and pct terms.
function offPpmGridBelowMinTicket(
  sizeUsd: number | undefined,
  input: MinTicketFloorInput,
): boolean {
  if (sizeUsd === undefined || !Number.isFinite(sizeUsd) || sizeUsd <= 0) return false;
  const sizeMicro = usdToMicroUsd(sizeUsd);
  if (sizeMicro === null || sizeMicro <= 0n) return false;
  const fixedFloors = [input.entrySizeFloorUsd, input.minEntrySizeUsd, input.extraFloorUsd];
  for (const fixedUsd of fixedFloors) {
    const floorMicro = usdToMicroUsd(nonNegativeFinite(fixedUsd));
    if (floorMicro !== null && floorMicro > 0n && usdMicroLessThan(sizeMicro, floorMicro)) {
      return true;
    }
  }
  const pct = nonNegativeFinite(input.minEntrySizePct);
  const equity = nonNegativeFinite(input.equityUsd);
  if (pct <= 0 || equity <= 0) return false;
  const equityMicro = usdToMicroUsd(equity);
  return equityMicro !== null && compareUsdMicroTimes(equityMicro, pct, sizeMicro) === 1;
}

/**
 * Blood-primary effective min-ticket check: dispatches the ticket-sizing
 * kernel through the persistent worker (independent of the opt-in worker
 * flags). Any worker-unavailable/error/malformed response applies the
 * worker-unavailable failure policy via `minTicketFailurePolicy`.
 */
export function belowEnterMinTicketEffect(
  rt: MinTicketRuntime,
  frame: MinTicketFrame,
  sizeUsd: number | undefined,
  deps: BloodEntryBatchDeps = {},
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const input = minTicketInputFor(rt, frame);
    if (!pctOnPpmGrid(input.minEntrySizePct)) {
      return offPpmGridBelowMinTicket(sizeUsd, input);
    }
    const request = minTicketRequest("min-ticket", [{ name: "entry", sizeUsd, input }]);
    const result = yield* failOpenPromise(
      "cycle.min-ticket-blood",
      () => runBloodEntryBatch([request], { ...deps, pool: frame.poolAddress }),
      () => null,
    );
    const decision = result === null ? undefined : request.read(result)["entry"];
    return decision?.belowMinTicket ?? minTicketFailurePolicy(sizeUsd, input);
  });
}
