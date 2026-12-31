#!/usr/bin/env bun
import "../engine/load-env.js";
import { Command } from "commander";
import { getCurrentVersion } from "../engine/version.js";
import { installOutputRedaction, setLoggerConsoleTarget } from "../engine/logger.js";

installOutputRedaction();

/**
 * Lazy command registration (cold-start): only the invoked command's module
 * is imported. Previously every invocation — including `--help`, `--version`
 * and light commands like `whoami` — statically imported all 30 command
 * modules, dragging in the engine graph (adapter SDK, Effect services,
 * sqlite-vec, the `dev` → run-engine → program chain, `@clack/prompts`, …).
 *
 * Mechanism: scan argv for the first positional token BEFORE registering
 * anything. If it names a known command (or alias), that command's group is
 * loaded with a dynamic `import()` and registered for real; every other
 * command is registered as a lightweight stub carrying exactly the metadata
 * Commander's top-level help renders from it (name, first alias, argument
 * signature, `[options]` presence, description). Subcommand `--help` output
 * therefore always comes from the real command object, and top-level
 * `--help` output is byte-identical as long as the stub table below stays in
 * sync with the real modules — the descriptions/args/option-presence were
 * captured from the live commands (see bench/cli-lazy-help.test.ts, which
 * diffs `--help` against the fully-loaded tree and fails on drift).
 *
 * Special cases:
 *  - `help <cmd>` selects <cmd>'s group so its real help is rendered.
 *  - The hidden `__complete` passthrough walks the live command tree, so it
 *    deliberately loads every group (previous behaviour, unchanged).
 *  - No/unknown first token registers stubs only: `--help`, `--version`,
 *    bare `prism`, `help`, and unknown-command errors/suggestions all render
 *    correctly from stubs.
 *  - A stub's action is a safety net for argv shapes the pre-scan cannot
 *    classify (e.g. exotic flag placement): it loads the real module and
 *    re-parses the tail argv against the real command.
 */

interface StubSpec {
  readonly name: string;
  /** Argument signature as Commander renders it, e.g. "<key>" or "[summary]". */
  readonly args?: string;
  /** Whether the real command defines options (drives the `[options]` suffix). */
  readonly options?: boolean;
  readonly alias?: string;
  readonly description: string;
}

type GroupLoader = (program: Command) => Promise<void>;

interface CommandGroup {
  /** Command names/aliases whose invocation selects this group. */
  readonly tokens: readonly string[];
  readonly stubs: readonly StubSpec[];
  readonly load: GroupLoader;
}

/** Loader for a group whose module exports ready-made Command objects. */
function exported(load: () => Promise<readonly Command[]>): GroupLoader {
  return async (program) => {
    for (const command of await load()) program.addCommand(command);
  };
}

/** Loader for a group whose module registers itself onto the program. */
function registrar(load: (program: Command) => Promise<void>): GroupLoader {
  return load;
}

// Registration order and stub metadata mirror the real command modules.
// Keep in sync: bench/cli-lazy-help.test.ts fails if top-level help drifts.
const GROUPS: readonly CommandGroup[] = [
  {
    tokens: ["setup"],
    stubs: [{ name: "setup", options: true, description: "Configure Prism trading agent" }],
    load: exported(async () => [(await import("./setup.js")).setupCommand]),
  },
  {
    tokens: ["register"],
    stubs: [
      {
        name: "register",
        description: "Register with Prism and get an API key",
      },
    ],
    load: exported(async () => [(await import("./register.js")).registerCommand]),
  },
  {
    tokens: ["login"],
    stubs: [
      {
        name: "login",
        options: true,
        description: "Sign in to Prism (API key, --siws, or --device)",
      },
    ],
    load: exported(async () => [(await import("./auth.js")).loginCommand]),
  },
  {
    tokens: ["logout"],
    stubs: [
      {
        name: "logout",
        options: true,
        description: "Revoke the current edge session (best-effort) and remove local auth session",
      },
    ],
    load: exported(async () => [(await import("./auth.js")).logoutCommand]),
  },
  {
    tokens: ["auth"],
    stubs: [
      {
        name: "auth",
        description: "Manage non-custodial edge auth sessions (whoami, sessions, revoke)",
      },
    ],
    load: exported(async () => [(await import("./auth.js")).authCommand]),
  },
  {
    tokens: ["relay"],
    stubs: [
      {
        name: "relay",
        options: true,
        description: "Pair and manage the opt-in E2EE agent relay",
      },
    ],
    load: exported(async () => [(await import("./relay.js")).relayCommand]),
  },
  {
    tokens: ["whoami"],
    stubs: [{ name: "whoami", description: "Show current user info" }],
    load: exported(async () => [(await import("./whoami.js")).whoamiCommand]),
  },
  {
    tokens: ["wallet"],
    stubs: [{ name: "wallet", description: "Manage Solana wallet" }],
    load: exported(async () => [(await import("./wallet.js")).walletCommand]),
  },
  {
    tokens: ["evm"],
    stubs: [
      {
        name: "evm",
        options: true,
        description: "Inspect and dry-run the Base/BSC EVM CLMM micro-canary executor",
      },
    ],
    load: exported(async () => [(await import("./evm.js")).evmCommand]),
  },
  {
    tokens: ["link-telegram"],
    stubs: [
      {
        name: "link-telegram",
        description: "Generate a one-time code to link your Telegram account",
      },
    ],
    load: exported(async () => [(await import("./telegram.js")).telegramCommand]),
  },
  {
    tokens: ["issue", "support"],
    stubs: [
      {
        name: "issue",
        args: "<text>",
        options: true,
        description: "File a sanitized GitHub issue (bug report or feature request)",
      },
      { name: "support", description: "Get support and issue-reporting links" },
    ],
    load: exported(async () => {
      const m = await import("./support.js");
      return [m.issueCommand, m.supportCommand];
    }),
  },
  {
    tokens: ["dev"],
    stubs: [{ name: "dev", options: true, description: "Start the trading agent" }],
    load: exported(async () => [(await import("./dev.js")).devCommand]),
  },
  {
    tokens: ["backtest"],
    stubs: [
      {
        name: "backtest",
        options: true,
        description: "Run historical simulation",
      },
    ],
    load: exported(async () => [(await import("./backtest.js")).backtestCommand]),
  },
  {
    tokens: ["update", "upgrade"],
    stubs: [
      {
        name: "update",
        alias: "upgrade",
        options: true,
        description: "Check for and apply updates",
      },
    ],
    load: exported(async () => {
      const m = await import("./update.js");
      m.updateCommand.alias("upgrade");
      return [m.updateCommand];
    }),
  },
  {
    tokens: ["version"],
    stubs: [{ name: "version", description: "Show current version" }],
    load: exported(async () => [(await import("./version.js")).versionCommand]),
  },
  {
    tokens: ["feedback"],
    stubs: [
      {
        name: "feedback",
        args: "[summary]",
        options: true,
        description: "Submit or manage feedback (files a sanitized GitHub issue by default)",
      },
    ],
    load: exported(async () => [(await import("./feedback.js")).feedbackCommand]),
  },
  {
    tokens: ["portfolio"],
    stubs: [
      {
        name: "portfolio",
        options: true,
        description: "View portfolio positions and P&L",
      },
    ],
    load: exported(async () => [(await import("./portfolio.js")).portfolioCommand]),
  },
  {
    tokens: ["report"],
    stubs: [
      {
        name: "report",
        options: true,
        description: "Profitability analytics: markouts, capital-time, and ASCII charts",
      },
    ],
    load: exported(async () => [(await import("./report.js")).reportCommand]),
  },
  {
    tokens: ["export"],
    stubs: [
      {
        name: "export",
        options: true,
        description: "Export audit-grade tax & accounting ledger (CSV/JSON + SHA-256 manifest)",
      },
    ],
    load: exported(async () => [(await import("./export.js")).exportCommand]),
  },
  {
    tokens: ["jupiter-v2"],
    stubs: [
      {
        name: "jupiter-v2",
        description: "Inspect Jupiter Swap V2 shadow A/B evidence and promotion gate",
      },
    ],
    load: exported(async () => [(await import("./jupiter-v2.js")).jupiterV2Command]),
  },
  {
    tokens: ["close"],
    stubs: [
      {
        name: "close",
        args: "<positionId>",
        description: "Close an open position: withdraw on-chain and settle the ledger",
      },
    ],
    load: exported(async () => [(await import("./close.js")).closeCommand]),
  },
  {
    tokens: ["reclaim-rent"],
    stubs: [
      {
        name: "reclaim-rent",
        options: true,
        description: "Reclaim rent from empty SPL/Token-2022 ATAs (live; safe exclusions)",
      },
    ],
    load: exported(async () => [(await import("./reclaim-rent.js")).reclaimRentCommand]),
  },
  {
    tokens: ["status"],
    stubs: [
      {
        name: "status",
        options: true,
        description: "Show current agent status for humans and agent runtimes",
      },
    ],
    load: exported(async () => [(await import("./status.js")).statusCommand]),
  },
  {
    tokens: ["watch"],
    stubs: [
      {
        name: "watch",
        options: true,
        description: "Live terminal dashboard (status refreshed on an interval)",
      },
    ],
    load: exported(async () => [(await import("./watch.js")).watchCommand]),
  },
  {
    tokens: ["tui"],
    stubs: [
      {
        name: "tui",
        description: "Full-screen terminal dashboard (Blood-rendered 100x30 frame)",
      },
    ],
    // tui-command.ts itself lazily imports cli/tui.ts only when invoked.
    load: exported(async () => [(await import("./tui-command.js")).tuiCommand]),
  },
  {
    tokens: ["doctor"],
    stubs: [
      {
        name: "doctor",
        options: true,
        description: "Validate Prism installation, registration, providers, and local state",
      },
    ],
    load: exported(async () => [(await import("./doctor.js")).doctorCommand]),
  },
  {
    tokens: ["alert"],
    stubs: [
      {
        name: "alert",
        description:
          "Inspect and test local-first direct alert sinks (Telegram/Discord/Slack/webhook)",
      },
    ],
    load: exported(async () => [(await import("./alert.js")).alertCommand]),
  },
  {
    tokens: ["bot"],
    stubs: [
      {
        name: "bot",
        description: "Local-first companion bot setup, runner, and share cards",
      },
    ],
    load: exported(async () => [(await import("./bot.js")).botCommand]),
  },
  {
    tokens: ["resume"],
    stubs: [
      {
        name: "resume",
        options: true,
        description: "Clear the current wallet's active autonomous safety pause",
      },
    ],
    load: exported(async () => [(await import("./resume.js")).resumeCommand]),
  },
  {
    tokens: ["telemetry"],
    stubs: [
      {
        name: "telemetry",
        description: "Manage local-first, opt-in fleet telemetry consent and spool",
      },
    ],
    load: exported(async () => [(await import("./telemetry.js")).telemetryCommand]),
  },
  {
    tokens: ["heartbeat"],
    stubs: [
      {
        name: "heartbeat",
        options: true,
        description: "Send one opt-in dead-man's-switch heartbeat ping (fail-open)",
      },
    ],
    load: exported(async () => [(await import("./heartbeat.js")).heartbeatCommand]),
  },
  {
    tokens: ["config"],
    stubs: [
      {
        name: "config",
        description:
          "Inspect or edit config (precedence: env > .env > config.toml > DB > defaults; secrets stay in .env)",
      },
    ],
    load: exported(async () => [(await import("./config.js")).configCommand]),
  },
  {
    tokens: ["audit-pnl"],
    stubs: [
      {
        name: "audit-pnl",
        options: true,
        description:
          "Verify the closed-position ledger (identity + rent provenance). Exits 1 on drift.",
      },
    ],
    load: registrar(async (program) => {
      (await import("./pnl-audit.js")).registerPnlAuditCommand(program);
    }),
  },
  {
    tokens: ["ledger-repair"],
    stubs: [
      {
        name: "ledger-repair",
        options: true,
        description:
          "Reconstruct missing realized PnL on unpriced/legacy closed rows from chain evidence (preview unless --apply)",
      },
    ],
    load: exported(async () => [(await import("./ledger-repair.js")).ledgerRepairCommand]),
  },
  {
    tokens: ["audit-replay"],
    stubs: [
      {
        name: "audit-replay",
        options: true,
        description:
          "Compare paper/backtest modeled PnL vs closed live positions (calibration bias)",
      },
    ],
    load: exported(async () => [(await import("./audit-replay.js")).auditReplayCommand]),
  },
  {
    tokens: ["capture-cycle"],
    stubs: [
      {
        name: "capture-cycle",
        options: true,
        description:
          "Record one paper scan cycle (inputs + decisions) to a replayable fixture, secrets redacted",
      },
    ],
    load: exported(async () => [(await import("./capture-cycle.js")).captureCycleCommand]),
  },
  {
    tokens: ["replay-cycle"],
    stubs: [
      {
        name: "replay-cycle",
        options: true,
        description:
          "Replay a captured scan cycle offline and diff its decisions (exit 1 on drift)",
      },
    ],
    load: exported(async () => [(await import("./replay-cycle.js")).replayCycleCommand]),
  },
  {
    tokens: ["audit-ledger"],
    stubs: [
      {
        name: "audit-ledger",
        options: true,
        description:
          "Read-only ledger audit: PnL identity drift, rent provenance + rule attribution. Exits 1 on drift.",
      },
    ],
    load: exported(async () => [(await import("./audit-ledger.js")).auditLedgerCommand]),
  },
  {
    tokens: ["scan-diag"],
    stubs: [
      {
        name: "scan-diag",
        options: true,
        description:
          "Run the live market gate against the live universe and print the rejection histogram.",
      },
    ],
    load: registrar(async (program) => {
      (await import("./scan-diag.js")).registerScanDiagCommand(program);
    }),
  },
  {
    tokens: ["raydium"],
    stubs: [
      {
        name: "raydium",
        args: "[address]",
        options: true,
        description:
          "Read-only Raydium market data: top pools, one pool, or stored radar snapshots",
      },
    ],
    load: exported(async () => [(await import("./raydium.js")).raydiumCommand]),
  },
  {
    tokens: ["systemone"],
    stubs: [
      {
        name: "systemone",
        description: "Inspect System One shadow judgments and outcome report",
      },
    ],
    load: exported(async () => [(await import("./systemone.js")).systemoneCommand]),
  },
  {
    tokens: ["raydium-paper"],
    stubs: [
      {
        name: "raydium-paper",
        options: true,
        description: "Read-only report of the opt-in paper-only Raydium CLMM book",
      },
    ],
    load: exported(async () => [(await import("./raydium-paper.js")).raydiumPaperCommand]),
  },
  {
    tokens: ["orca-paper"],
    stubs: [
      {
        name: "orca-paper",
        options: true,
        description: "Read-only report of the opt-in paper-only Orca Whirlpool book",
      },
    ],
    load: exported(async () => [(await import("./orca-paper.js")).orcaPaperCommand]),
  },
  {
    tokens: ["dlmm-pro-paper"],
    stubs: [
      {
        name: "dlmm-pro-paper",
        description: "Inspect or reset the opt-in paper-only Meteora DLMM Pro book",
      },
    ],
    load: exported(async () => [(await import("./dlmm-pro-paper.js")).dlmmProPaperCommand]),
  },
  {
    tokens: ["pool", "lp", "share"],
    stubs: [
      {
        name: "pool",
        args: "<address>",
        options: true,
        description:
          "Inspect any Meteora DLMM pool: bins, LPs, and who owns each bin (on-demand, read-only)",
      },
      {
        name: "lp",
        args: "<address>",
        options: true,
        description:
          "Inspect any LP wallet's open DLMM positions: ranges, values, fees (read-only)",
      },
      {
        name: "share",
        options: true,
        description: "Render a shareable own-PnL card (sealed JSON artifact with --out)",
      },
    ],
    load: registrar(async (program) => {
      (await import("./explorer.js")).registerExplorerCommands(program);
    }),
  },
  {
    tokens: ["forensics"],
    stubs: [
      {
        name: "forensics",
        options: true,
        description: "Per-rule and per-pool PnL attribution from the local ledger (read-only)",
      },
    ],
    load: exported(async () => [(await import("./forensics.js")).forensicsCommand]),
  },
  {
    tokens: ["epoch-regression"],
    stubs: [
      {
        name: "epoch-regression",
        options: true,
        description:
          "Show the current deploy/config epoch regression and optionally file it to GitHub",
      },
    ],
    load: exported(async () => [(await import("./epoch-regression.js")).epochRegressionCommand]),
  },
  {
    tokens: ["venue"],
    stubs: [
      {
        name: "venue",
        description:
          "Read-only multi-venue pool inspection (Raydium, Orca, Meteora DLMM Pro, DAMM v2)",
      },
    ],
    load: exported(async () => [(await import("./venue.js")).venueCommand]),
  },
  {
    tokens: ["backup", "restore"],
    stubs: [
      {
        name: "backup",
        options: true,
        description:
          "Archive the live SQLite databases with a verifiable manifest (read-only on the sources)",
      },
      {
        name: "restore",
        args: "<archive>",
        options: true,
        description: "Verify and restore a Prism backup archive",
      },
    ],
    load: exported(async () => {
      const m = await import("./backup.js");
      return [m.backupCommand, m.restoreCommand];
    }),
  },
  {
    tokens: ["db"],
    stubs: [
      {
        name: "db",
        description: "SQLite database maintenance (offline compaction, retention pruning)",
      },
    ],
    load: exported(async () => [(await import("./db-maintenance.js")).dbCommand]),
  },
  {
    tokens: ["copy-feed"],
    stubs: [
      {
        name: "copy-feed",
        options: true,
        description: "Serve the copy-trading signal feed consumed by COPY_SIGNALS_ENDPOINT",
      },
    ],
    load: exported(async () => [(await import("./copy-feed.js")).copyFeedCommand]),
  },
  {
    tokens: ["blizz"],
    stubs: [
      {
        name: "blizz",
        description: "Assess copy-trading wallets with Blizz wallet-quality verdicts (read-only)",
      },
    ],
    load: exported(async () => [(await import("./blizz.js")).blizzCommand]),
  },
  {
    tokens: ["propose", "proposals", "approve", "reject"],
    stubs: [
      {
        name: "propose",
        options: true,
        description: "Enqueue a decision proposal for the engine (inert until approved + gated)",
      },
      {
        name: "proposals",
        options: true,
        description: "List queued agent proposals (pending/approved/rejected)",
      },
      {
        name: "approve",
        args: "<proposalIds...>",
        options: true,
        description: "Approve queued proposal(s) for supervised execution on the next engine cycle",
      },
      {
        name: "reject",
        args: "<proposalIds...>",
        options: true,
        description: "Reject queued proposal(s) so they never execute",
      },
    ],
    // Subcommands do not inherit exitOverride: proposal commands must throw
    // parse errors so the envelope catch in main can format them as JSON.
    load: registrar(async (program) => {
      const m = await import("./proposals.js");
      for (const cmd of [m.proposeCommand, m.proposalsCommand, m.approveCommand, m.rejectCommand]) {
        cmd.exitOverride();
        program.addCommand(cmd);
      }
    }),
  },
  {
    tokens: ["mcp"],
    stubs: [
      {
        name: "mcp",
        description: "Run the Prism MCP server over stdio (spawned by your agent harness)",
      },
    ],
    load: exported(async () => [(await import("./mcp.js")).mcpCommand]),
  },
  {
    tokens: ["completion", "__complete"],
    stubs: [
      {
        name: "completion",
        args: "<shell>",
        description: "Print a shell completion script (bash, zsh, fish)",
      },
    ],
    load: registrar(async (program) => {
      (await import("./completion.js")).registerCompletionCommand(program);
    }),
  },
];

const GROUP_BY_TOKEN = new Map<string, CommandGroup>();
for (const group of GROUPS) {
  for (const token of group.tokens) GROUP_BY_TOKEN.set(token, group);
}

/** First positional argv token (skipping flags and `--`) and its index. */
function firstPositional(args: readonly string[]): {
  token: string;
  index: number;
} | null {
  for (let i = 0; i < args.length; i++) {
    const token = args[i] ?? "";
    // Commander still dispatches the token after `--` (`prism -- status`
    // runs status), so `--` does not stop the search.
    if (token === "--" || token.startsWith("-")) continue;
    return { token, index: i };
  }
  return null;
}

/**
 * Which group to load for real: the one named by the first positional
 * token, `help`'s target group, or "all" for the hidden `__complete`
 * passthrough (which walks the full tree). Null = stubs only.
 */
function selectGroup(args: readonly string[]): CommandGroup | "all" | null {
  const first = firstPositional(args);
  if (!first) return null;
  if (first.token === "__complete") return "all";
  if (first.token === "help") {
    const target = firstPositional(args.slice(first.index + 1));
    return target ? (GROUP_BY_TOKEN.get(target.token) ?? null) : null;
  }
  return GROUP_BY_TOKEN.get(first.token) ?? null;
}

/**
 * Fallback for argv shapes the pre-scan cannot classify: load the real
 * command into an ephemeral root and re-parse the tail argv after the
 * command token against it.
 */
async function redispatch(group: CommandGroup, name: string): Promise<void> {
  const ephemeral = new Command("prism");
  await group.load(ephemeral);
  const real = ephemeral.commands.find((c) => c.name() === name || c.aliases().includes(name));
  if (!real) throw new Error(`prism: internal error: no command '${name}'`);
  const argv = process.argv;
  const index = argv.findIndex((t, i) => i >= 2 && (t === name || real.aliases().includes(t)));
  const tail = index >= 0 ? argv.slice(index + 1) : [];
  await real.parseAsync([argv[0] ?? "bun", name, ...tail]);
}

/**
 * Lightweight stand-in for a not-yet-loaded command. Carries only the
 * metadata top-level help/suggestions render from; its `--help` surface is
 * never shown in practice because invoking `<cmd> --help` selects the real
 * group in the pre-scan. The dummy option exists solely so Commander's
 * `[options]` suffix appears exactly as it does for the real command.
 */
function stubCommand(group: CommandGroup, spec: StubSpec): Command {
  // `.argument()`, not args in the name string: Commander renders
  // `"pool <address>"` + options as `pool <address> [options]` in the
  // parent listing, while the real commands render `pool [options]
  // <address>`. The .argument() form matches byte-for-byte.
  const command = new Command(spec.name).description(spec.description);
  if (spec.args) command.argument(spec.args);
  if (spec.alias) command.alias(spec.alias);
  if (spec.options) command.option("--__lazy-stub");
  command.action(async () => {
    await redispatch(group, spec.name);
  });
  return command;
}

const program = new Command();

program
  .name("prism")
  .description("Prism — autonomous liquidity agent")
  .version(getCurrentVersion())
  .addHelpText(
    "after",
    `
Quickstart (local-first, paper by default):
  HELIUS_API_KEY=<KEY> prism setup --non-interactive   # or SOLANA_RPC_URL=<keyed URL>
  prism doctor                                    # verify config/RPC/wallet
  prism dev                                       # paper trading (default)

Agents: prefer --json on read commands (status, portfolio, doctor, update
--check-only); stdout is machine-parseable on those paths. See
docs/agent-harness.md and llms.txt for the full agent contract.

Exit codes: 0 = ok · 1 = failure (doctor: any FAIL) · 2 = update applied,
restart required.`,
  );

const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--json") || cliArgs.includes("-j")) {
  setLoggerConsoleTarget("stderr");
}

const selected = selectGroup(cliArgs);
for (const group of GROUPS) {
  if (selected === "all" || selected === group) {
    await group.load(program);
  } else {
    for (const spec of group.stubs) program.addCommand(stubCommand(group, spec));
  }
}

program.exitOverride();
// Proposal commands get exitOverride in their group loader (above) so parse
// errors throw into the envelope catch below.
try {
  await program.parseAsync();
} catch (err) {
  // Help/version display throws a CommanderError with exitCode 0 under
  // exitOverride — that is success, not a failure.
  // SAFETY: CommanderError carries a numeric exitCode; any other error shape reads undefined and falls through to failure handling below.
  if ((err as { exitCode?: unknown }).exitCode === 0) process.exit(0);
  // Proposal-queue commands promise one JSON envelope on stdout even for
  // usage errors (missing args, unknown flags); other commands keep the
  // default commander stderr + exit-1 behavior (already printed). The EVM
  // commands promise the same envelope, but only when --json was requested.
  const proposalCommands = ["propose", "proposals", "approve", "reject"];
  const invoked = process.argv[2];
  const message = (err instanceof Error ? err.message : String(err)).replace(/^error:\s*/u, "");
  const jsonRequested = cliArgs.includes("--json") || cliArgs.includes("-j");
  if (invoked === "evm" && jsonRequested) {
    console.log(JSON.stringify({ ok: false, error: { code: "usage_error", message } }));
  } else if (invoked !== undefined && proposalCommands.includes(invoked)) {
    console.log(JSON.stringify({ ok: false, code: "usage", message }));
  } else if (!(err instanceof Error)) {
    console.error(String(err));
  } else if (err.name !== "CommanderError" && err.message.length > 0) {
    console.error(`error: ${err.message}`);
  }
  process.exit(1);
}
