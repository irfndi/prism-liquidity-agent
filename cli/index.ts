#!/usr/bin/env bun
import "../engine/load-env.js";
import { Command } from "commander";
import { setupCommand } from "./setup.js";
import { registerCommand } from "./register.js";
import { loginCommand } from "./login.js";
import { whoamiCommand } from "./whoami.js";
import { walletCommand } from "./wallet.js";
import { telegramCommand } from "./telegram.js";
import { subscriptionCommand } from "./subscription.js";
import { issueCommand, supportCommand } from "./support.js";
import { devCommand } from "./dev.js";
import { backtestCommand } from "./backtest.js";
import { updateCommand } from "./update.js";
import { versionCommand } from "./version.js";
import { feedbackCommand } from "./feedback.js";
import { referralCommand } from "./referral.js";
import { portfolioCommand } from "./portfolio.js";
import { closeCommand } from "./close.js";
import { statusCommand } from "./status.js";
import { watchCommand } from "./watch.js";
import { tuiCommand } from "./tui-command.js";
import { doctorCommand } from "./doctor.js";
import { resumeCommand } from "./resume.js";
import { telemetryCommand } from "./telemetry.js";
import { configCommand } from "./config.js";
import { registerPnlAuditCommand } from "./pnl-audit.js";
import { registerScanDiagCommand } from "./scan-diag.js";
import { registerExplorerCommands } from "./explorer.js";
import { forensicsCommand } from "./forensics.js";
import { backupCommand, restoreCommand } from "./backup.js";
import { copyFeedCommand } from "./copy-feed.js";
import { proposeCommand, proposalsCommand, approveCommand, rejectCommand } from "./proposals.js";
import { mcpCommand } from "./mcp.js";
import { getCurrentVersion } from "../engine/version.js";
import { registerCompletionCommand } from "./completion.js";

const program = new Command();

program
  .name("prism")
  .description("Prism — autonomous liquidity agent")
  .version(getCurrentVersion())
  .addHelpText(
    "after",
    `
Quickstart (local-first, paper by default):
  prism setup --non-interactive --rpc-url=<URL>   # or --helius-key=<KEY>
  prism doctor                                    # verify config/RPC/wallet
  prism dev                                       # paper trading (default)

Agents: prefer --json on read commands (status, portfolio, doctor, update
--check-only); stdout is machine-parseable on those paths. See
docs/agent-harness.md and llms.txt for the full agent contract.

Exit codes: 0 = ok · 1 = failure (doctor: any FAIL) · 2 = update applied,
restart required.`,
  );

program.addCommand(setupCommand);
program.addCommand(registerCommand);
program.addCommand(loginCommand);
program.addCommand(whoamiCommand);
program.addCommand(walletCommand);
program.addCommand(telegramCommand);
program.addCommand(subscriptionCommand);
program.addCommand(issueCommand);
program.addCommand(supportCommand);
program.addCommand(devCommand);
program.addCommand(backtestCommand);
program.addCommand(updateCommand);
updateCommand.alias("upgrade");
program.addCommand(versionCommand);
program.addCommand(feedbackCommand);
program.addCommand(referralCommand);
program.addCommand(portfolioCommand);
program.addCommand(closeCommand);
program.addCommand(statusCommand);
program.addCommand(watchCommand);
program.addCommand(tuiCommand);
program.addCommand(doctorCommand);
program.addCommand(resumeCommand);
program.addCommand(telemetryCommand);
program.addCommand(configCommand);
registerPnlAuditCommand(program);
registerScanDiagCommand(program);
registerExplorerCommands(program);
program.addCommand(forensicsCommand);
program.addCommand(backupCommand);
program.addCommand(restoreCommand);
program.addCommand(copyFeedCommand);
program.addCommand(proposeCommand);
program.addCommand(proposalsCommand);
program.addCommand(approveCommand);
program.addCommand(rejectCommand);
program.addCommand(mcpCommand);
registerCompletionCommand(program);

program.exitOverride();
// Subcommands do not inherit exitOverride: proposal commands must throw
// parse errors so the envelope catch below can format them as JSON.
for (const cmd of [proposeCommand, proposalsCommand, approveCommand, rejectCommand]) {
  cmd.exitOverride();
}
try {
  await program.parseAsync();
} catch (err) {
  // Proposal-queue commands promise one JSON envelope on stdout even for
  // usage errors (missing args, unknown flags); other commands keep the
  // default commander stderr + exit-1 behavior (already printed).
  const proposalCommands = ["propose", "proposals", "approve", "reject"];
  const invoked = process.argv[2];
  if (invoked !== undefined && proposalCommands.includes(invoked)) {
    console.log(
      JSON.stringify({
        ok: false,
        code: "usage",
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  process.exit(1);
}
