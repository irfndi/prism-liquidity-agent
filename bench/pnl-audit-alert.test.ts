import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { emptyQuarantineByReason } from "../engine/ledger-classification.js";
import type { PnlAudit } from "../engine/pnl-audit.js";
import { reportPnlAuditAlarm } from "../engine/cycle/pnl-audit-alert.js";
import type { AlertApi, EngineAlert } from "../engine/services.js";

function audit(overrides: Partial<PnlAudit> = {}): PnlAudit {
  return {
    closedCount: 1,
    findings: [],
    counts: { ok: 0, drift: 0, unpriced: 0, "rent-unaccounted": 0 },
    rentBackfill: [],
    reportedUsd: 0,
    adjustedUsd: 0,
    quarantined: {
      count: 0,
      byReason: emptyQuarantineByReason(),
      positionIds: [],
      entries: [],
    },
    economicClosedCount: 1,
    actualization: {
      actualizedRows: 0,
      negativeResidualRows: 0,
      residualForcedRows: 0,
      independentlyVerifiedRows: 0,
      actualizedUsd: 0,
      negativeResidualUsd: 0,
      independentlyVerifiedUsd: 0,
      lineageRows: 0,
      lineageBookedUsd: 0,
      crossCheckedRows: 0,
      crossCheckMismatches: 0,
      maxSaleExcessUsd: null,
    },
    ...overrides,
  };
}

describe("pnl-audit invariant alarm", () => {
  it("sends a critical alert for drift and rent-unaccounted findings", async () => {
    const alerts: EngineAlert[] = [];
    const alertSvc: AlertApi = {
      sendAlert: (alert) =>
        Effect.sync(() => {
          alerts.push(alert);
        }),
      recordFeeClaim: () => Effect.void,
    };
    await Effect.runPromise(
      reportPnlAuditAlarm(
        alertSvc,
        audit({
          findings: [
            {
              positionId: "pos-drift",
              status: "drift",
              driftUsd: 1.5,
              reason: "reported differs from derived",
            },
          ],
          counts: { ok: 0, drift: 1, unpriced: 0, "rent-unaccounted": 0 },
        }),
      ),
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      type: "pnl_audit",
      severity: "critical",
    });
    expect(alerts[0]?.message).toContain("1 finding");
  });

  it("does not alert when only unpriced findings are present", async () => {
    const alerts: EngineAlert[] = [];
    const alertSvc: AlertApi = {
      sendAlert: (alert) =>
        Effect.sync(() => {
          alerts.push(alert);
        }),
      recordFeeClaim: () => Effect.void,
    };
    await Effect.runPromise(
      reportPnlAuditAlarm(
        alertSvc,
        audit({
          findings: [
            { positionId: "pos-unpriced", status: "unpriced", driftUsd: null, reason: "unknown" },
          ],
          counts: { ok: 0, drift: 0, unpriced: 1, "rent-unaccounted": 0 },
        }),
      ),
    );
    expect(alerts).toHaveLength(0);
  });
});
