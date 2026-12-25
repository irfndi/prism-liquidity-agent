/** Deterministic fee-realization A/B harness (#594). */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runFeeRealizationAb } from "../engine/fee-realization-ab.js";
import { FEE_REALIZATION_AB_FIXTURES } from "../engine/fee-realization-ab-fixtures.js";

const root = join(import.meta.dirname, "..");

describe("fee-realization A/B harness", () => {
  it("is deterministic and covers all four arms across normal/runner/hot lanes", () => {
    const first = runFeeRealizationAb(FEE_REALIZATION_AB_FIXTURES);
    const second = runFeeRealizationAb(FEE_REALIZATION_AB_FIXTURES);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.generatedAtMs).toBeNull();
    expect(first.deterministic).toBe(true);
    expect(first.arms.map((entry) => entry.arm.id)).toEqual([
      "claim_to_wallet",
      "default",
      "auto_compound",
      "accumulate_sol",
    ]);
    for (const arm of first.arms) {
      expect(arm.lanes.map((lane) => lane.lane)).toEqual(["normal", "runner", "hot"]);
      expect(arm.overall.fixtureCount).toBe(6);
    }
    expect(new Set(first.fixtures.map((fixture) => fixture.lane))).toEqual(
      new Set(["normal", "runner", "hot"]),
    );
  });

  it("distinguishes claim-to-wallet, auto-compound and accumulate-sol", () => {
    const result = runFeeRealizationAb(FEE_REALIZATION_AB_FIXTURES);
    const byArm = new Map(result.arms.map((entry) => [entry.arm.id, entry]));
    const legacy = byArm.get("claim_to_wallet")!;
    const currentDefault = byArm.get("default")!;
    const autoCompound = byArm.get("auto_compound")!;
    const accumulate = byArm.get("accumulate_sol")!;

    for (const lane of ["normal", "runner", "hot"] as const) {
      const legacyLane = legacy.lanes.find((entry) => entry.lane === lane)!;
      const accumulateLane = accumulate.lanes.find((entry) => entry.lane === lane)!;
      const compoundLane = autoCompound.lanes.find((entry) => entry.lane === lane)!;
      const defaultLane = currentDefault.lanes.find((entry) => entry.lane === lane)!;

      // Legacy arm strands claimed fees as idle wallet tokens.
      expect(legacyLane.idleFeeTokensUsd).toBeGreaterThan(0);
      expect(legacyLane.feeEfficiencyPct ?? 0).toBeLessThan(accumulateLane.feeEfficiencyPct ?? 0);
      expect(accumulateLane.netSolPnl).toBeGreaterThan(legacyLane.netSolPnl);

      // Accumulate-sol realizes everything into SOL at a conversion haircut.
      expect(accumulateLane.idleFeeTokensUsd).toBeCloseTo(0);
      expect(accumulateLane.convertedSolFeesUsd).toBeGreaterThan(0);
      expect(accumulateLane.feeEfficiencyPct).toBeCloseTo(100);
      expect(accumulateLane.feeRetentionPct ?? 100).toBeLessThan(100);

      // Auto-compound compounds positive-yield claims and converts the rest;
      // it never strands fees and never compounds negative exposure.
      expect(compoundLane.compoundedFeesUsd).toBeGreaterThan(0);
      expect(compoundLane.convertedSolFeesUsd).toBeGreaterThan(0);
      expect(compoundLane.idleFeeTokensUsd).toBeCloseTo(0);
      expect(compoundLane.negativeExposureCompounds).toBe(0);
      expect(compoundLane.netSolPnl).toBeGreaterThanOrEqual(accumulateLane.netSolPnl - 0.01);

      // Current default fallback must match accumulate-sol economics.
      expect(defaultLane.netSolPnl).toBeCloseTo(accumulateLane.netSolPnl, 8);
      expect(defaultLane.feeEfficiencyPct).toBeCloseTo(accumulateLane.feeEfficiencyPct ?? 0, 8);
    }
    expect(autoCompound.overall.compoundedFeesUsd).toBeGreaterThan(0);
    expect(autoCompound.overall.netSolPnl).toBeGreaterThan(accumulate.overall.netSolPnl);
  });

  it("emits PASS verdicts for the promoted arms and a REFERENCE row for legacy", () => {
    const result = runFeeRealizationAb(FEE_REALIZATION_AB_FIXTURES);
    for (const verdict of result.verdicts) {
      if (verdict.arm === "claim_to_wallet") {
        expect(verdict.verdict).toBe("REFERENCE");
      } else {
        expect(verdict.verdict, `${verdict.arm}/${verdict.lane}`).toBe("PASS");
        expect(verdict.checks.length).toBeGreaterThan(0);
        expect(verdict.checks.every((item) => item.passed)).toBe(true);
      }
    }
  });

  it("keeps bundled profiles conservative: no auto-compound promotion before paper evidence", () => {
    const profileFiles = readdirSync(join(root, "profiles"))
      .filter((file) => file.endsWith(".toml"))
      .sort();
    expect(profileFiles).toEqual([
      "balanced.toml",
      "conservative.toml",
      "default.toml",
      "research.toml",
    ]);
    for (const file of profileFiles) {
      const text = readFileSync(join(root, "profiles", file), "utf8");
      const autoCompound = /^AUTO_COMPOUND_FEES\s*=\s*(.+?)\s*$/m.exec(text)?.[1];
      expect(autoCompound, `${file}: AUTO_COMPOUND_FEES`).not.toBe("true");
      const destination = /^FEE_DESTINATION\s*=\s*(.+?)\s*$/m.exec(text)?.[1];
      if (destination !== undefined) {
        expect(destination, `${file}: FEE_DESTINATION`).toMatch(/^"?accumulate-(sol|quote)"?$/);
      }
    }
  });
});
