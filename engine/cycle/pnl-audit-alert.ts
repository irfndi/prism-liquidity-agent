import * as Effect from "effect/Effect";
import { logger } from "./cycle-support.js";
import { pnlAuditAlarmFindings, type PnlAudit } from "../pnl-audit.js";
import type { AlertApi } from "../services.js";

export function reportPnlAuditAlarm(
  alertSvc: AlertApi,
  audit: PnlAudit,
): Effect.Effect<void, never> {
  const alarmFindings = pnlAuditAlarmFindings(audit);
  if (alarmFindings.length === 0) return Effect.void;
  logger.error("[pnl-audit] Ledger invariant violated by recent closes", {
    drift: audit.counts.drift,
    rentUnaccounted: audit.counts["rent-unaccounted"],
    findings: alarmFindings,
  });
  return alertSvc.sendAlert({
    type: "pnl_audit",
    severity: "critical",
    message: `[pnl-audit] Ledger invariant violated by recent closes (${alarmFindings.length} finding(s))`,
    data: {
      count: alarmFindings.length,
      drift: audit.counts.drift,
      rentUnaccounted: audit.counts["rent-unaccounted"],
      positionIds: alarmFindings.map((finding) => finding.positionId),
    },
  });
}
