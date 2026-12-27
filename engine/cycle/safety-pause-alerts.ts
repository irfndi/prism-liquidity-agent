import * as Effect from "effect/Effect";
import {
  emitSafetyPauseTransition,
  type SafetyPauseState,
  type SafetyPauseTransition,
} from "../companion-events.js";
import type { AlertApi, EngineAlert } from "../services.js";

export function safetyPauseAlert(transition: SafetyPauseTransition): EngineAlert {
  const armed = transition.kind === "triggered";
  return {
    type: "safety_pause",
    severity: "critical",
    message: armed
      ? `Safety pause armed: ${transition.reason} — entries and rebalances are halted`
      : `Safety pause resolved: ${transition.reason} — trading resumes`,
    data: {
      transition: transition.kind,
      reason: transition.reason,
      triggeredAt: transition.triggeredAt,
      resolvedAt: transition.resolvedAt,
    },
  };
}

export function announceSafetyPauseTransition(
  alertSvc: AlertApi,
  pause: SafetyPauseState | null,
): Effect.Effect<SafetyPauseTransition | null, never> {
  const transition = emitSafetyPauseTransition(pause);
  if (transition === null) return Effect.succeed(null);
  return alertSvc.sendAlert(safetyPauseAlert(transition)).pipe(Effect.as(transition));
}
