#!/usr/bin/env bun
/**
 * Small-book economics experiment readout (issue #590).
 *
 * Deterministic offline fixture experiment comparing ticket floors, entry-size
 * ceilings, slot-aware sizing, hold horizons, and idle-redeploy assumptions.
 * No network, wallet, clock, or environment reads.
 *
 * Usage:
 *   bun run small-book-economics
 *   bun scripts/small-book-economics.ts --json
 */
import {
  runSmallBookEconomicsExperiment,
  type SmallBookArmResult,
  type SmallBookEconomicsResult,
} from "../engine/book-economics-experiment.js";

const result: SmallBookEconomicsResult = runSmallBookEconomicsExperiment();

const usd = (value: number | null): string =>
  value === null ? "n/a" : `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(2)}`;
const pct = (value: number | null): string => (value === null ? "n/a" : `${value.toFixed(1)}%`);

function formatArmRow(arm: SmallBookArmResult): string {
  return (
    `| ${arm.arm.id} | ${arm.tradesOpened} (${arm.normalTrades}n/${arm.runnerTrades}r; ${arm.tradesSkippedMinTicket} min, ${arm.tradesSkippedSlots} slots, ${arm.tradesSkippedCash} cash) | ` +
    `${usd(arm.totalTicketsUsd)} | ${usd(arm.grossFeesUsd)} | ${usd(arm.netAfterCostPnlUsd)} (${pct(arm.netAfterCostPnlPct)}) | ` +
    `${pct(arm.grossFeeYieldOnDeployedPct)} | ${pct(arm.averageDeploymentPct)} | ${pct(arm.maxDrawdownPct)} | ` +
    `${pct(arm.maxSingleTicketSharePct)} | ${arm.idleRedeploys} | ${arm.verdict} |`
  );
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(
    "Small-book economics experiment (#590) — deterministic fixtures (NOT live paper evidence)\n" +
      `book: $${result.book.equityUsd} equity, ${result.book.slots} slots, SOL $${result.book.solPriceUsd}; ` +
      `fixtures: ${result.fixtures.count} opportunities (${result.fixtures.lanes.normal} normal, ${result.fixtures.lanes.launch_runner} runner) over ${result.fixtures.windowDays}d\n`,
  );
  console.log(
    "| arm | trades (skip) | tickets | gross fees | net after cost | fee yield | avg deployment | max drawdown | max ticket share | idle redeploys | verdict |",
  );
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const arm of result.arms) {
    console.log(formatArmRow(arm));
  }
  console.log("\nVerdicts (thresholds):");
  console.log(
    `  net-after-cost >= ${usd(result.thresholds.minNetAfterCostPnlUsd)}; drawdown <= ${result.thresholds.maxDrawdownPct}%; ` +
      `average deployment >= ${result.thresholds.minAverageDeploymentPct}%; single ticket share <= ${result.thresholds.maxSingleTicketSharePct}%`,
  );
  for (const arm of result.arms) {
    console.log(
      `  ${arm.arm.id.padEnd(24)} ${arm.verdict}${arm.failedChecks.length > 0 ? ` — ${arm.failedChecks.join("; ")}` : ""}`,
    );
  }
  console.log(`\nRecommendation: ${result.recommendation}`);
  console.log(`\n${result.note}`);
}
