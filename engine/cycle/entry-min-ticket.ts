/**
 * Shared effective min-ticket check. Used by the finalized ENTER tail and by
 * rotation challenger checks so both read the exact same floor inputs: dust
 * floor, configured USD & equity-pct minimums, and capital-policy minimum
 * ticket.
 */
import { belowEffectiveMinTicket } from "../entry-sizing.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

type MinTicketRuntime = Pick<LiveProgramRuntime, "config" | "entryFloorUsd" | "capitalPolicyFor">;
type MinTicketFrame = Pick<LivePoolFrame, "portfolioValueUsd">;

export function belowEnterMinTicket(
  rt: MinTicketRuntime,
  frame: MinTicketFrame,
  sizeUsd: number | undefined,
): boolean {
  return belowEffectiveMinTicket(sizeUsd, {
    entrySizeFloorUsd: rt.entryFloorUsd(),
    minEntrySizeUsd: rt.config.minEntrySizeUsd,
    minEntrySizePct: rt.config.minEntrySizePct,
    equityUsd: frame.portfolioValueUsd,
    extraFloorUsd: rt.capitalPolicyFor(frame.portfolioValueUsd).minTicketUsd,
  });
}
