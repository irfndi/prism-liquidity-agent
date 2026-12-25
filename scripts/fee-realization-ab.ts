#!/usr/bin/env bun
/**
 * Fee-realization A/B (#594) — deterministic offline readout.
 *
 * Compares the claim-to-wallet baseline, the current default fallback,
 * auto-compound, and accumulate-sol over fixed replay fixtures using the
 * production pure fee gates. No network, no wallet, no clock.
 *
 * Usage:
 *   bun scripts/fee-realization-ab.ts
 *   bun scripts/fee-realization-ab.ts --json
 */
import { runFeeRealizationAb } from "../engine/fee-realization-ab.js";
import { FEE_REALIZATION_AB_FIXTURES } from "../engine/fee-realization-ab-fixtures.js";

const result = runFeeRealizationAb(FEE_REALIZATION_AB_FIXTURES);

const usd = (value: number): string => `$${value.toFixed(4)}`;
const pct = (value: number | null): string => (value === null ? "n/a" : `${value.toFixed(1)}%`);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(
    "Fee-realization A/B (#594) — deterministic fixtures (NOT live paper evidence)\n" +
      `fixtures: ${result.fixtures.map((fixture) => `${fixture.id}(${fixture.lane},${fixture.snapshots} snapshots)`).join(", ")}`,
  );
  for (const armResult of result.arms) {
    console.log(`\n${armResult.arm.id} — ${armResult.arm.label}`);
    console.log(
      "| lane | gross fees | net SOL PnL | fee retention | fee efficiency | claim/swap/conv costs | compound costs | drawdown | turnover/day | idle tokens | compounds | conversions |",
    );
    console.log("|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const metrics of [...armResult.lanes, armResult.overall]) {
      const realizationCosts =
        metrics.claimCostsUsd + metrics.conversionCostsUsd + metrics.swapTxCostsUsd;
      console.log(
        `| ${metrics.lane} | ${usd(metrics.grossFeesUsd)} | ${metrics.netSolPnl.toFixed(6)} SOL | ${pct(metrics.feeRetentionPct)} | ${pct(metrics.feeEfficiencyPct)} | ${usd(realizationCosts)} | ${usd(metrics.compoundCostsUsd)} | ${metrics.drawdownPct.toFixed(2)}% | ${metrics.turnoverPerDay.toFixed(2)} | ${usd(metrics.idleFeeTokensUsd)} | ${metrics.compounds} | ${metrics.conversions} |`,
      );
    }
  }
  console.log("\nVerdicts (thresholds: docs/fee-realization-ab.md):");
  for (const verdict of result.verdicts) {
    const failed = verdict.checks.filter((item) => !item.passed);
    console.log(
      `  ${verdict.arm.padEnd(15)} ${verdict.lane.padEnd(6)} ${verdict.verdict}${
        failed.length > 0
          ? ` — ${failed.map((item) => `${item.name}: ${item.detail}`).join("; ")}`
          : ""
      }`,
    );
  }
  console.log(
    `\n${result.note}\n` +
      "net SOL PnL counts only SOL-denominated proceeds; legacy idle fee tokens are reported separately.\n" +
      "fee retention = gross fees kept after conversion/claim costs; fee efficiency = share compounded, converted to SOL or swept at exit.",
  );
}
