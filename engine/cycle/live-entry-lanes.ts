/** ENTER-slot dispatch across the launch/runner and normal ENTER lanes. */

import * as Effect from "effect/Effect";
import { resolveEnterLaneContext } from "./live-entry-lane-context.js";
import { runLaunchLaneStage } from "./live-entry-launch-lane.js";
import { runNormalLaneStage } from "./live-entry-normal-lane.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

export function runEnterSlotPhase(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    const lane = yield* resolveEnterLaneContext(rt, frame);
    // oxlint-disable-next-line complexity -- extracted live ENTER dispatch keeps the ordered lane chain.
    if (frame.enterCandidate.qualified) {
      frame.enterGateRejected = yield* runLaunchLaneStage(rt, frame, lane, frame.enterGateRejected);
      frame.enterGateRejected = yield* runNormalLaneStage(rt, frame, lane, frame.enterGateRejected);
    }
  });
}
