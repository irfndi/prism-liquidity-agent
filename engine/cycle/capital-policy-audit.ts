/** @file AX-CAP: the per-cycle `[capital-policy]` audit row.
 *
 * Derived sizing must never be silent. Once per cycle this records one row
 * naming the inputs the capital policy used (equity, the configured
 * percentages, the measured overhead, which clamp bound the ticket) and the
 * resulting ticket / deployed ceiling / position count — or, on degenerate
 * input, the refusal code and reason.
 *
 * Recorded as an EXECUTED HOLD on a sentinel pool address so the row is
 * visible in the audit ledger while staying invisible to per-pool attribution
 * and rejection counts: those skip executed non-ENTER rows, and the sentinel
 * can never match a real base58 pool.
 *
 * Telemetry only — a failure here must never replace the cycle's result.
 */
import { CAPITAL_POLICY_AUDIT_POOL, formatCapitalPolicyAuditRow } from "../capital-policy.js";
import { createLogger } from "../logger.js";
import * as Effect from "effect/Effect";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { capitalPolicyForCycle } from "./runtime-capital.js";
import {
  noteSentinelAuditRowWritten,
  sentinelAuditSignature,
  shouldSkipUnchangedSentinelAuditRow,
} from "./sentinel-audit.js";

const logger = createLogger("capital-policy");

export function recordCapitalPolicyAuditRow(
  rt: LiveProgramRuntime,
  cycleId: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const row = formatCapitalPolicyAuditRow(capitalPolicyForCycle(rt));
    logger.info(row, { cycleId });
    const nowMs = Date.now();
    const signature = sentinelAuditSignature(cycleId, row);
    if (shouldSkipUnchangedSentinelAuditRow(rt, CAPITAL_POLICY_AUDIT_POOL, signature, nowMs)) {
      return;
    }
    const written = yield* rt.audit
      .recordDecision({
        timestamp: nowMs,
        cycleId,
        poolAddress: CAPITAL_POLICY_AUDIT_POOL,
        action: "HOLD",
        confidence: 1,
        reasoning: row,
        riskResult: { approved: true, reason: row },
        executed: true,
        paperTrading: rt.config.paperTrading,
      })
      .pipe(Effect.result);
    if (written._tag === "Success") {
      noteSentinelAuditRowWritten(rt, CAPITAL_POLICY_AUDIT_POOL, signature, nowMs);
    }
  }).pipe(Effect.catchCause(() => Effect.void));
}
