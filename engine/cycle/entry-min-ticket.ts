/**
 * Shared effective min-ticket check. Used by the finalized ENTER tail and by
 * rotation challenger checks so both read the exact same floor inputs: dust
 * floor, configured USD & equity-pct minimums, and capital-policy minimum
 * ticket.
 */
import { belowEffectiveMinTicket, type MinTicketFloorInput } from "../entry-sizing.js";
import { minTicketRequest, runBloodEntryBatch } from "../blood-entry-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import * as Effect from "effect/Effect";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type MinTicketRuntime = Pick<LiveProgramRuntime, "config" | "entryFloorUsd" | "capitalPolicyFor">;
type MinTicketFrame = Pick<LivePoolFrame, "portfolioValueUsd" | "poolAddress">;

function minTicketInputFor(rt: MinTicketRuntime, frame: MinTicketFrame): MinTicketFloorInput {
  return {
    entrySizeFloorUsd: rt.entryFloorUsd(),
    minEntrySizeUsd: rt.config.minEntrySizeUsd,
    minEntrySizePct: rt.config.minEntrySizePct,
    equityUsd: frame.portfolioValueUsd,
    extraFloorUsd: rt.capitalPolicyFor(frame.portfolioValueUsd).minTicketUsd,
  };
}

export function belowEnterMinTicket(
  rt: MinTicketRuntime,
  frame: MinTicketFrame,
  sizeUsd: number | undefined,
): boolean {
  return belowEffectiveMinTicket(sizeUsd, minTicketInputFor(rt, frame));
}

/**
 * Batched Blood-backed twin of `belowEnterMinTicket`: dispatches the
 * ticket-sizing kernel through the persistent worker when the flags are on and
 * falls back to the TypeScript oracle on any failure or when flags are off.
 */
export function belowEnterMinTicketEffect(
  rt: MinTicketRuntime,
  frame: MinTicketFrame,
  sizeUsd: number | undefined,
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const input = minTicketInputFor(rt, frame);
    const request = minTicketRequest("min-ticket", [{ name: "entry", sizeUsd, input }]);
    const result = yield* failOpenPromise(
      "cycle.min-ticket-blood",
      () => runBloodEntryBatch([request], { pool: frame.poolAddress }),
      () => null,
    );
    return (
      (result === null ? undefined : request.read(result)["entry"]) ??
      belowEffectiveMinTicket(sizeUsd, input)
    );
  });
}
