import { describe, expect, it } from "vitest";
import { runSmallBookEconomicsExperiment } from "../engine/book-economics-experiment.js";

describe("small-book economics experiment harness", () => {
  it("is deterministic (no clock/network/env inputs) and returns explicit thresholds", () => {
    const first = runSmallBookEconomicsExperiment();
    const second = runSmallBookEconomicsExperiment();
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.deterministic).toBe(true);
    expect(first.generatedAtMs).toBeNull();
    expect(first.schemaVersion).toBe(1);
    expect(first.thresholds).toEqual({
      minNetAfterCostPnlUsd: 0,
      maxDrawdownPct: 20,
      minAverageDeploymentPct: 40,
      maxSingleTicketSharePct: 40,
    });
    expect(first.fixtures.count).toBe(224);
    expect(first.fixtures.lanes).toEqual({ normal: 149, launch_runner: 75 });
    expect(first.arms.length).toBeGreaterThanOrEqual(12);
    for (const arm of first.arms) {
      expect(["PASS", "FAIL"]).toContain(arm.verdict);
      if (arm.verdict === "FAIL") expect(arm.failedChecks.length).toBeGreaterThan(0);
      expect(arm.maxDrawdownPct).toBeGreaterThanOrEqual(0);
      expect(arm.averageDeploymentPct).toBeGreaterThanOrEqual(0);
      expect(arm.maxSingleTicketSharePct).toBeGreaterThanOrEqual(0);
    }
    expect(first.recommendation.length).toBeGreaterThan(0);
    expect(first.note).toContain("No live config defaults are changed");
  });

  it("distinguishes ticket floors, slot-aware sizing, max-pct/allocation, hold horizon, and idle capital", () => {
    const result = runSmallBookEconomicsExperiment();
    const byId = new Map(result.arms.map((arm) => [arm.arm.id, arm]));
    const baseline = byId.get("baseline")!;
    const floor25 = byId.get("floor_25")!;
    const floor35 = byId.get("floor_35")!;
    const slotAware = byId.get("slot_aware_floor_25")!;
    const maxpct05 = byId.get("maxpct_0.5")!;
    const maxpct06alloc06 = byId.get("maxpct_0.6_alloc_0.6")!;
    const hold1h = byId.get("hold_1h")!;
    const hold4h = byId.get("hold_4h")!;
    const idleOff = byId.get("idle_off")!;
    const idleUsdc = byId.get("idle_usdc_only")!;
    const idleSol = byId.get("idle_sol_aware")!;

    // $25/$35 floors skip tickets below the floor instead of raising them.
    expect(floor25.tradesSkippedMinTicket).toBeGreaterThan(0);
    expect(floor35.tradesSkippedMinTicket).toBeGreaterThan(floor25.tradesSkippedMinTicket);
    expect(floor25.tradesOpened).toBeLessThan(baseline.tradesOpened);
    expect(floor25.netAfterCostPnlUsd).not.toBe(baseline.netAfterCostPnlUsd);

    // Slot-aware equal-slot sizing differs from wallet-fraction sizing.
    expect(slotAware.tradesOpened).not.toBe(baseline.tradesOpened);
    expect(slotAware.maxSingleTicketSharePct).toBeLessThan(40);
    expect(slotAware.maxSingleTicketSharePct).not.toBe(baseline.maxSingleTicketSharePct);

    // Raising MAX_ENTRY_SIZE_PCT alone is inert while MAX_PER_POOL_ALLOCATION_PCT
    // at 0.4 binds; raising both lifts concentration to 60% and fails the risk cap.
    expect(maxpct05.tradesOpened).toBe(floor25.tradesOpened);
    expect(maxpct05.netAfterCostPnlUsd).toBeCloseTo(floor25.netAfterCostPnlUsd, 6);
    expect(maxpct06alloc06.maxSingleTicketSharePct).toBeCloseTo(60, 6);
    expect(maxpct06alloc06.verdict).toBe("FAIL");
    expect(maxpct06alloc06.failedChecks.some((check) => check.includes("ticket share"))).toBe(true);

    // Longer holds change fee accrual and round-trip count.
    expect(hold4h.tradesOpened).not.toBe(hold1h.tradesOpened);
    expect(hold4h.grossFeesUsd).not.toBe(hold1h.grossFeesUsd);

    // Idle-redeploy arms: USDC-only redeploys from the paper cash ledger;
    // SOL-aware converts that cash into SOL idle capital and redeploys too.
    expect(idleOff.idleRedeploys).toBe(0);
    expect(idleUsdc.idleRedeploys).toBeGreaterThan(0);
    expect(idleUsdc.tradesOpened).toBeGreaterThan(idleOff.tradesOpened);
    expect(idleSol.idleRedeploys).toBeGreaterThan(0);
    expect(idleSol.tradesOpened).toBeGreaterThan(idleOff.tradesOpened);
    expect(idleSol.averageDeploymentPct).toBeGreaterThan(idleOff.averageDeploymentPct);
  });
});
