import { Command } from "commander";
import { createLogger } from "../engine/logger.js";

const logger = createLogger("backtest");

export const backtestCommand = new Command("backtest")
  .description("Run historical simulation")
  .option("-d, --days <number>", "Simulation duration in days", "7")
  .option("-p, --pools <addresses>", "Comma-separated pool addresses")
  .option("-s, --source <type>", 'Data source: "synthetic" or "replay"', "synthetic")
  .option("--db <path>", "SQLite database path for replay source", "./prism.db")
  .option("--seed <number>", "Unsigned 32-bit seed for repeatable synthetic runs")
  .option(
    "--seeds <numbers>",
    "Comma-separated unique unsigned 32-bit seeds for a synthetic robustness sweep (max 32)",
  )
  .option("--entry-cost-bps <number>", "Entry execution cost in basis points (0-10000)", "0")
  .option("--exit-cost-bps <number>", "Exit execution cost in basis points (0-10000)", "0")
  .option(
    "--fixed-action-cost-usd <number>",
    "Fixed USD cost applied to each entry or exit (0-100000)",
    "0",
  )
  .option(
    "--fee-share-ref-width <bins>",
    "Reference width in bins for concentration-aware fee share (0-10000)",
  )
  .option(
    "--trailing-stop-pct <fraction>",
    "Trailing-stop distance as a fraction (0-0.5); default replay 0.10",
  )
  .option(
    "--trailing-stop-confirm-cycles <n>",
    "Consecutive breach cycles before the trailing stop fires (1-10); default replay 2 (live default)",
  )
  .option("--hot-window", "Enable the hot-window lane in replay (default off)")
  .option(
    "--max-position-loss-pct <fraction>",
    "Replay loss cap: EXIT at -(deposited x fraction), e.g. 0.35 (0 = off)",
  )
  .option("--loss-cap-cooldown-ms <ms>", "Pool cooldown after a loss-cap exit (0 = off)")
  .option("--oor-cooldown-ms <ms>", "Pool cooldown after an OOR exit (0 = off)")
  .option("--repeat-oor-cooldown-ms <ms>", "Escalated OOR cooldown (defaults to --oor-cooldown-ms)")
  .option("--min-reentry-cooldown-ms <ms>", "Churn throttle armed on every exit (0 = off)")
  .option(
    "--consecutive-loss-limit <n>",
    "Consecutive priced losing closes that trip the breaker (0 = off)",
  )
  .option("--consecutive-loss-cooldown-ms <ms>", "Cooldown armed by the consecutive-loss breaker")
  .option("--json", "Emit a structured JSON report (decomposition, walk-forward, CI, stress grid)")
  .action(async () => {
    // Deferred: ops/backtest pulls the replay kernel graph; importing it
    // here keeps `prism backtest --help` light.
    const { runBacktest } = await import("../ops/backtest.js");
    // Filter out the subcommand name so the underlying backtest parser sees only
    // its own flags (e.g. --days, --pools).
    const args = process.argv.slice(2).filter((a) => a !== "backtest");
    if (!args.includes("--json")) logger.info("Starting backtest...");
    try {
      await runBacktest(args);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });
