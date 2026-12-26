/** @file The per-cycle policy audit rows, recorded together.
 *
 * Both rows answer the same question — "what did the engine's derived policies
 * decide this cycle, and on what inputs" — and both are telemetry: a failure in
 * either must never replace the cycle's result. Grouped here so the cycle
 * teardown reads as one step and neither row can be added without the other
 * noticing.
 */
import { recordCapitalPolicyAuditRow } from "./capital-policy-audit.js";
import { recordDerivedMoneyAuditRow } from "./derived-money-audit.js";
import * as Effect from "effect/Effect";
import type { LiveProgramRuntime } from "./live-program-types.js";

export function recordCyclePolicyAuditRows(
  rt: LiveProgramRuntime,
  cycleId: string,
): Effect.Effect<void, never> {
  return Effect.andThen(
    recordCapitalPolicyAuditRow(rt, cycleId),
    recordDerivedMoneyAuditRow(rt, cycleId),
  );
}
