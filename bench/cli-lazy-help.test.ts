/**
 * Lazy CLI dispatch drift guard (cold-start refactor).
 *
 * `cli/index.ts` now imports only the invoked command's module and
 * registers cheap stubs for the rest. The stubs carry the metadata
 * Commander's top-level help renders (name, alias, args, `[options]`
 * presence, description), so this suite pins the rendered surface to the
 * fully-loaded tree built here from the real modules:
 *
 *  - spawned `prism --help` (and bare `prism`) must match the in-process
 *    fully-loaded program's helpInformation() exactly (modulo the
 *    program-level after-help text, which the in-process program omits);
 *  - spawned `prism <cmd> --help` for every visible command must render
 *    that real command's helpInformation() (plus its after-help text);
 *  - `prism help <cmd>` samples and the `upgrade` alias route likewise;
 *  - `--version` / `version` print the engine version.
 *
 * If a command is renamed, re-described, or gains/loses options or args
 * without updating the stub table in cli/index.ts, the top-level equality
 * fails here.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { Command } from "commander";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { getCurrentVersion } from "../engine/version.js";

import { setupCommand } from "../cli/setup.js";
import { registerCommand } from "../cli/register.js";
import { loginCommand } from "../cli/login.js";
import { whoamiCommand } from "../cli/whoami.js";
import { walletCommand } from "../cli/wallet.js";
import { telegramCommand } from "../cli/telegram.js";
import { subscriptionCommand } from "../cli/subscription.js";
import { issueCommand, supportCommand } from "../cli/support.js";
import { devCommand } from "../cli/dev.js";
import { backtestCommand } from "../cli/backtest.js";
import { updateCommand } from "../cli/update.js";
import { versionCommand } from "../cli/version.js";
import { feedbackCommand } from "../cli/feedback.js";
import { referralCommand } from "../cli/referral.js";
import { portfolioCommand } from "../cli/portfolio.js";
import { closeCommand } from "../cli/close.js";
import { statusCommand } from "../cli/status.js";
import { watchCommand } from "../cli/watch.js";
import { tuiCommand } from "../cli/tui-command.js";
import { doctorCommand } from "../cli/doctor.js";
import { resumeCommand } from "../cli/resume.js";
import { telemetryCommand } from "../cli/telemetry.js";
import { configCommand } from "../cli/config.js";
import { registerPnlAuditCommand } from "../cli/pnl-audit.js";
import { registerScanDiagCommand } from "../cli/scan-diag.js";
import { raydiumCommand } from "../cli/raydium.js";
import { raydiumPaperCommand } from "../cli/raydium-paper.js";
import { orcaPaperCommand } from "../cli/orca-paper.js";
import { registerExplorerCommands } from "../cli/explorer.js";
import { forensicsCommand } from "../cli/forensics.js";
import { venueCommand } from "../cli/venue.js";
import { backupCommand, restoreCommand } from "../cli/backup.js";
import { dbCommand } from "../cli/db-maintenance.js";
import { copyFeedCommand } from "../cli/copy-feed.js";
import {
  proposeCommand,
  proposalsCommand,
  approveCommand,
  rejectCommand,
} from "../cli/proposals.js";
import { mcpCommand } from "../cli/mcp.js";
import { registerCompletionCommand } from "../cli/completion.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");

/** Fully-loaded program mirroring the pre-lazy cli/index.ts registration. */
function buildFullProgram(): Command {
  const program = new Command();
  program
    .name("prism")
    .description("Prism — autonomous liquidity agent")
    .version(getCurrentVersion());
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
  updateCommand.alias("upgrade");
  program.addCommand(updateCommand);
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
  program.addCommand(raydiumCommand);
  program.addCommand(raydiumPaperCommand);
  program.addCommand(orcaPaperCommand);
  registerExplorerCommands(program);
  program.addCommand(forensicsCommand);
  program.addCommand(venueCommand);
  program.addCommand(backupCommand);
  program.addCommand(restoreCommand);
  program.addCommand(dbCommand);
  program.addCommand(copyFeedCommand);
  program.addCommand(proposeCommand);
  program.addCommand(proposalsCommand);
  program.addCommand(approveCommand);
  program.addCommand(rejectCommand);
  program.addCommand(mcpCommand);
  registerCompletionCommand(program);
  return program;
}

let childEnv: Record<string, string>;
let fullProgram: Command;

function spawnCli(args: string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const decode = (b: Uint8Array): string => new TextDecoder().decode(b);
  return {
    exitCode: result.exitCode ?? -1,
    // oxlint-disable-next-line no-control-regex -- test output may carry ANSI; NO_COLOR is set, this is belt-and-braces.
    output: (decode(result.stdout) + decode(result.stderr)).replace(/\u001b\[[0-9;]*m/g, ""),
  };
}

beforeAll(() => {
  // Hermetic sandbox (same pattern as bench/e2e-backtest.test.ts): isolated
  // HOME + install/config/data dirs so spawned --help/version never touch
  // the developer's real config, DB, or keys. All spawns here are help /
  // version paths, which perform no network I/O.
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "prism-lazy-help-home-"));
  const sandboxInstall = path.join(isolatedHome, "install");
  fs.mkdirSync(sandboxInstall, { recursive: true });
  childEnv = {};
  for (const [key, value] of Object.entries({
    ...process.env,
    NO_COLOR: "1",
    HOME: isolatedHome,
    PRISM_INSTALL_DIR: sandboxInstall,
    PRISM_CONFIG_DIR: path.join(isolatedHome, ".config", "prism"),
    PRISM_DATA_DIR: path.join(isolatedHome, ".local", "share", "prism"),
  })) {
    if (value !== undefined) childEnv[key] = value;
  }
  delete childEnv.WALLET_PRIVATE_KEY;
  fullProgram = buildFullProgram();
});

describe("cli lazy dispatch (--help surface parity)", () => {
  it("top-level --help matches the fully-loaded tree; bare invocation exits 1 with the same help", () => {
    const expected = fullProgram.helpInformation().trimEnd();
    for (const [args, exitCode] of [
      [["--help"], 0],
      [["-h"], 0],
      [[], 1],
      [["help"], 0],
    ] as const) {
      const { exitCode: rc, output } = spawnCli([...args]);
      expect(rc, args.join(" ") || "(bare)").toBe(exitCode);
      const prefix = output.split("\nQuickstart")[0] ?? "";
      expect(prefix.trimEnd(), args.join(" ") || "(bare)").toBe(expected);
    }
  }, 180_000);

  it("--version and version print the engine version", () => {
    for (const args of [["--version"], ["-V"], ["version"]]) {
      const { exitCode, output } = spawnCli(args);
      expect(exitCode, args.join(" ")).toBe(0);
      expect(output.trim(), args.join(" ")).toBe(getCurrentVersion());
    }
  }, 180_000);

  it("unknown commands error (with suggestion) from the stub table", () => {
    const bogus = spawnCli(["bogus"]);
    expect(bogus.exitCode).toBe(1);
    expect(bogus.output).toContain("error: unknown command 'bogus'");
    const typo = spawnCli(["statsu"]);
    expect(typo.exitCode).toBe(1);
    expect(typo.output).toContain("(Did you mean status?)");
    const helpBogus = spawnCli(["help", "bogus"]);
    expect(helpBogus.exitCode).toBe(1);
    expect(helpBogus.output.split("\nQuickstart")[0]?.trimEnd()).toBe(
      fullProgram.helpInformation().trimEnd(),
    );
  }, 180_000);

  it("every visible subcommand --help renders its real command help", () => {
    const visible = fullProgram.commands.filter((c) => c.name() !== "__complete");
    expect(visible.length).toBeGreaterThanOrEqual(34);
    for (const cmd of visible) {
      const { exitCode, output } = spawnCli([cmd.name(), "--help"]);
      expect(exitCode, cmd.name()).toBe(0);
      // helpInformation() omits after-help text; spawned output is
      // helpInformation() followed by it, so assert the prefix.
      expect(output.startsWith(cmd.helpInformation().trimEnd()), cmd.name()).toBe(true);
    }
    // Alias routing: `upgrade` must land on the real update command.
    const alias = spawnCli(["upgrade", "--help"]);
    expect(alias.exitCode).toBe(0);
    expect(alias.output.startsWith(updateCommand.helpInformation().trimEnd())).toBe(true);
  }, 300_000);

  it("help <cmd> renders real help for sampled plain, registrar, and completion commands", () => {
    for (const name of ["status", "pool", "completion", "tui"]) {
      const cmd = fullProgram.commands.find((c) => c.name() === name);
      if (!cmd) throw new Error(`test setup: full program missing command ${name}`);
      const { exitCode, output } = spawnCli(["help", name]);
      expect(exitCode, name).toBe(0);
      expect(output.startsWith(cmd.helpInformation().trimEnd()), name).toBe(true);
    }
  }, 180_000);
});
