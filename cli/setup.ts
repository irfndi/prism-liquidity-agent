import { Command } from "commander";
import * as p from "@clack/prompts";
import { PublicKey } from "@solana/web3.js";
import fs from "fs";
import { pingInstall, requireRegistered, type PrismCredentials } from "./api.js";
import { ensurePrismConfigDir, getPrismEnvPath, getPrismDbPath } from "../engine/paths.js";
import { PUBLIC_SOLANA_RPC_URL } from "../engine/config-service.js";
import { mergeEnvContent } from "./env-merge.js";

/** Parsed flags of the setup command (commander supplies the option bag). */
interface SetupOptions {
  nonInteractive?: boolean;
  heliusKey?: string;
  rpcUrl?: string;
  rpcFallbackUrl?: string;
  jupiterApiKey?: string;
  walletKeyFile?: string;
  watchlist?: string;
  paperTrading?: boolean;
}

/** Values collected from either the flag path or the interactive wizard. */
interface SetupAnswers {
  heliusKey: string;
  walletKey: string;
  watchlistPools: string;
  paperTrading: boolean;
  rpcUrl: string;
  rpcFallbackUrl: string;
  jupiterApiKey: string;
}

function escapeEnv(value: string): string {
  if (value.includes("\n") || value.includes("\r")) {
    throw new Error("Environment values cannot contain newlines");
  }
  return value;
}

/** Wallet key from the keypair file if provided, otherwise from env (untrimmed). */
function readWalletKey(options: SetupOptions): string {
  if (!options.walletKeyFile) {
    return process.env.WALLET_PRIVATE_KEY || "";
  }
  try {
    return fs.readFileSync(options.walletKeyFile, "utf-8").trim();
  } catch {
    console.error(`Error: Could not read wallet key file: ${options.walletKeyFile}`);
    process.exit(1);
  }
}

/** First defined value, falling back to env then to "" (flag-or-env resolution). */
function firstNonEmpty(primary: string | undefined, secondary: string | undefined): string {
  return primary || secondary || "";
}

/**
 * RPC URL for non-interactive setup: flag, env, Helius-derived, then the
 * keyless public RPC. Keyless setup must succeed (paper trading needs no
 * key); the public endpoint is rate-limited, so say so once on stderr.
 */
function resolveNonInteractiveRpcUrl(
  flagUrl: string | undefined,
  envUrl: string | undefined,
  heliusKey: string,
): string {
  let rpcUrl = firstNonEmpty(flagUrl, envUrl);
  if (rpcUrl === "" && heliusKey !== "") {
    rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${heliusKey}`;
  }
  if (rpcUrl === "") {
    console.error(
      "No RPC configured — using the keyless public Solana RPC (rate-limited; " +
        "fine for paper, not for live). Pass --rpc-url=<URL> or --helius-key for a dedicated provider.",
    );
    return PUBLIC_SOLANA_RPC_URL;
  }
  return rpcUrl;
}

/** Live trading needs a wallet key; paper trading does not. Exits otherwise. */
function requireNonInteractiveWallet(paperTrading: boolean, walletKey: string): void {
  if (paperTrading || walletKey.trim() !== "") return;
  console.error("Error: Wallet private key is required when paper trading is disabled.");
  console.error(
    "Provide via --wallet-key-file, WALLET_PRIVATE_KEY env var, or run 'prism wallet generate' / 'prism wallet import --file <path>' first.",
  );
  process.exit(1);
}

function loadNonInteractiveAnswers(options: SetupOptions): SetupAnswers {
  const configuredHeliusKey = firstNonEmpty(options.heliusKey, process.env.HELIUS_API_KEY);
  const rpcUrl = resolveNonInteractiveRpcUrl(
    options.rpcUrl,
    process.env.SOLANA_RPC_URL,
    configuredHeliusKey,
  );
  const paperTrading = options.paperTrading !== false;
  const walletKey = readWalletKey(options);
  requireNonInteractiveWallet(paperTrading, walletKey);

  return {
    heliusKey: configuredHeliusKey,
    walletKey,
    watchlistPools: firstNonEmpty(options.watchlist, ""),
    paperTrading,
    rpcUrl,
    rpcFallbackUrl: firstNonEmpty(options.rpcFallbackUrl, process.env.SOLANA_RPC_FALLBACK_URL),
    jupiterApiKey: firstNonEmpty(options.jupiterApiKey, process.env.JUPITER_API_KEY),
  };
}

/** Coerce an interactive text answer to a string (blank when skipped). */
function toTextAnswer(value: string | symbol | undefined): string {
  // SAFETY: The @clack/prompts group resolves each answer to its prompt's primitive type, and onCancel exits before a symbol can reach this coercion.
  return (value as string) || "";
}

/** Interactive RPC URL: answer, else Helius-derived, else keyless public. */
function resolveInteractiveRpcUrl(rpcUrl: string, heliusKey: string): string {
  const resolved =
    rpcUrl.trim() === "" && heliusKey.trim() !== ""
      ? `https://mainnet.helius-rpc.com/?api-key=${heliusKey}`
      : rpcUrl;
  if (resolved.trim() === "") {
    p.log.warn(
      "No RPC configured — using the keyless public Solana RPC (rate-limited). You can set a provider later in .env.",
    );
    return PUBLIC_SOLANA_RPC_URL;
  }
  return resolved;
}

/** Live trading needs a wallet key; paper trading does not. Cancels otherwise. */
function requireInteractiveWallet(paperTrading: boolean, walletKey: string): void {
  if (paperTrading || walletKey.trim() !== "") return;
  p.cancel("Wallet private key is required when paper trading is disabled.");
  process.exit(1);
}

async function promptInteractiveSetup(): Promise<SetupAnswers> {
  // Interactive mode
  console.clear();
  p.intro("  Prism Setup  ");

  const answers = await p.group(
    {
      heliusKey: () =>
        p.password({
          message: "Helius API key (optional with a custom RPC; blank = none)",
          validate: (v) => (v && v.length <= 8 ? "Key too short" : undefined),
        }),

      rpcUrl: () =>
        p.text({
          message: "Primary Solana RPC URL (optional with Helius key)",
          placeholder: "https://...",
          initialValue: process.env.SOLANA_RPC_URL ?? "",
        }),

      rpcFallbackUrl: () =>
        p.text({
          message: "Fallback Solana RPC URL (optional)",
          placeholder: "https://...",
          initialValue: process.env.SOLANA_RPC_FALLBACK_URL ?? "",
        }),

      jupiterApiKey: () =>
        p.text({
          message: "Jupiter API key (optional, improves price API limits)",
          placeholder: "leave blank to use public fallback",
          initialValue: process.env.JUPITER_API_KEY ?? "",
        }),

      walletKey: () =>
        p.password({
          message: "Wallet private key (optional, for live trading; blank = paper)",
        }),

      watchlistPools: () =>
        p.text({
          message: "Watchlist pools (comma-separated, leave blank for pool discovery)",
          placeholder: "ABC123...,DEF456...",
          initialValue: "",
        }),

      paperTrading: () =>
        p.confirm({
          message: "Enable paper trading?",
          initialValue: true,
        }),
    },
    {
      onCancel: () => {
        p.cancel("Setup cancelled.");
        // 130 (SIGINT convention): agents must distinguish cancel from success.
        process.exit(130);
      },
    },
  );

  const heliusKey = toTextAnswer(answers.heliusKey);
  const rpcUrl = resolveInteractiveRpcUrl(toTextAnswer(answers.rpcUrl), heliusKey);
  const rpcFallbackUrl = toTextAnswer(answers.rpcFallbackUrl);
  const jupiterApiKey = toTextAnswer(answers.jupiterApiKey);
  const walletKey = toTextAnswer(answers.walletKey);
  const watchlistPools = toTextAnswer(answers.watchlistPools);
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  const paperTrading = answers.paperTrading as boolean;
  requireInteractiveWallet(paperTrading, walletKey);

  return {
    heliusKey,
    walletKey,
    watchlistPools,
    paperTrading,
    rpcUrl,
    rpcFallbackUrl,
    jupiterApiKey,
  };
}

function buildEnvContent(answers: SetupAnswers): string {
  return [
    "# RPC providers",
    `HELIUS_API_KEY=${escapeEnv(answers.heliusKey)}`,
    `SOLANA_RPC_URL=${escapeEnv(answers.rpcUrl)}`,
    `SOLANA_RPC_FALLBACK_URL=${escapeEnv(answers.rpcFallbackUrl)}`,
    `JUPITER_API_KEY=${escapeEnv(answers.jupiterApiKey)}`,
    "",
    "# Wallet (optional — leave empty for paper trading)",
    `WALLET_PRIVATE_KEY=${escapeEnv(answers.walletKey)}`,
    "",
    "# Trading mode",
    `PAPER_TRADING=${String(answers.paperTrading)}`,
    "SCAN_INTERVAL_MS=600000",
    "MIN_POOL_TVL_USD=50000",
    "MIN_FEE_IL_RATIO=1.2",
    "TVL_DROP_EXIT_PCT=0.30",
    "VOLUME_AUTH_THRESHOLD=0.70",
    "MAX_OPEN_POSITIONS=3",
    "CONFIDENCE_THRESHOLD=0.65",
    "TRAILING_STOP_PCT=0.10",
    "",
    "# SQLite",
    `SQLITE_DB_PATH=${escapeEnv(getPrismDbPath())}`,
    "",
    "",
    "# System One shadow judgments (optional Clef-2 decision model, default off)",
    "# Uncomment to enable: SYSTEMONE_ENABLED=true plus your Cloudflare account id + token (Workers AI Read/Edit).",
    "#SYSTEMONE_ENABLED=false",
    "#CLOUDFLARE_ACCOUNT_ID=",
    "#CLOUDFLARE_API_TOKEN=",
    "#SYSTEMONE_CACHE_TTL_MS=2700000",
    "",
    "# External harness proposals (prism propose / prism mcp)",
    "#AGENT_PROPOSAL_MODE=autonomous",
    "",
    "# Pools",
    `WATCHLIST_POOLS=${escapeEnv(answers.watchlistPools)}`,
    // Blank watchlist means discovery (the wizard prompt promises this);
    // without a pool source a fresh agent scans nothing forever.
    ...(answers.watchlistPools.trim() === "" ? ["ENABLE_POOL_DISCOVERY=true"] : []),
  ].join("\n");
}

function writeEnvFile(envContent: string): void {
  ensurePrismConfigDir();
  const envPath = getPrismEnvPath();
  const existingEnv = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf-8") : null;
  if (existingEnv !== null) {
    const backupPath = `${envPath}.backup.${Date.now()}`;
    // Backup may contain WALLET_PRIVATE_KEY: write with 0o600 and never
    // clobber an existing destination (exclusive create).
    fs.writeFileSync(backupPath, existingEnv, { mode: 0o600, flag: "wx" });
    console.warn(`⚠ Existing .env found. Backup created at: ${backupPath}`);
  }
  // MERGE, never replace: unknown user keys (WATCHLIST_POOLS, MARKET_SCAN_*,
  // AGENT_PROPOSAL_MODE, custom comments) survive a re-run; managed keys get the
  // fresh wizard values; new defaults are appended. An empty wizard value
  // never wipes a non-empty existing value.
  const mergedEnv = existingEnv === null ? envContent : mergeEnvContent(existingEnv, envContent);
  fs.writeFileSync(envPath, mergedEnv, { mode: 0o600 });
  fs.chmodSync(envPath, 0o600);
}

/**
 * Fail-fast validation before anything is written (AX P0-4/#6): a malformed
 * RPC URL or watchlist entry must die HERE with an actionable message, not
 * as a raw Effect stack at first `prism dev`.
 */
function validateSetupAnswers(answers: SetupAnswers): void {
  for (const [label, urls] of [
    ["SOLANA_RPC_URL", answers.rpcUrl],
    ["SOLANA_RPC_FALLBACK_URL", answers.rpcFallbackUrl],
  ] as const) {
    // Both slots accept comma-separated provider lists; validate each leg.
    for (const url of urls
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        console.error(`Error: ${label} entry is not a valid URL.`);
        process.exit(1);
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        console.error(`Error: ${label} entry must use http(s): ${parsed.host}`);
        process.exit(1);
      }
    }
  }
  for (const entry of answers.watchlistPools
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    try {
      new PublicKey(entry);
    } catch {
      console.error(`Error: WATCHLIST_POOLS entry is not a valid Solana public key: ${entry}`);
      process.exit(1);
    }
  }
}

function printSetupComplete(isNonInteractive: boolean): void {
  if (!isNonInteractive) {
    p.note(
      [
        "✓ .env created",
        "",
        "Next steps:",
        "  1. Run agent:     prism dev",
        "  2. Run backtest:  prism backtest",
      ].join("\n"),
      "Setup complete",
    );
    p.outro("Happy rebalancing!");
  } else {
    console.log("✓ .env created");
    console.log("Next steps: prism doctor  ·  prism dev");
  }
}

export const setupCommand = new Command("setup")
  .description("Configure Prism trading agent")
  .option("--non-interactive", "Run without prompts (for agents/CI)")
  .option("--helius-key <key>", "Optional Helius API key")
  .option("--rpc-url <url>", "Primary Solana RPC URL (comma-separated for multiple providers)")
  .option(
    "--rpc-fallback-url <url>",
    "Optional fallback RPC URL(s) (comma-separated for multiple providers)",
  )
  .option("--jupiter-api-key <key>", "Optional Jupiter API key")
  .option("--wallet-key-file <path>", "Path to Solana wallet keypair file (optional)")
  .option("--watchlist <pools>", "Comma-separated pool addresses")
  .option("--paper-trading", "Enable paper trading (default: true)")
  .option("--no-paper-trading", "Disable paper trading (live; requires a wallet key)")
  .action(async (options) => {
    const isNonInteractive = options.nonInteractive;
    // AX P0-4: never hang an agent/CI job on the interactive wizard.
    if (!isNonInteractive && !process.stdin.isTTY) {
      console.error(
        "Error: stdin is not a terminal — interactive setup would hang. " +
          "Run: prism setup --non-interactive --rpc-url=<URL> [--helius-key=<KEY>] [--wallet-key-file=<PATH>] [--no-paper-trading]",
      );
      process.exit(1);
    }
    let credentials: PrismCredentials | null = null;
    try {
      credentials = await requireRegistered(true);
    } catch (err) {
      console.warn(
        `Continuing without a Prism account (${err instanceof Error ? err.message : String(err)}). Cloud features stay disabled; setup continues locally.`,
      );
    }

    const answers = isNonInteractive
      ? loadNonInteractiveAnswers(options)
      : await promptInteractiveSetup();
    validateSetupAnswers(answers);

    writeEnvFile(buildEnvContent(answers));
    await pingInstall("setup", credentials ? { userId: credentials.userId } : {});
    printSetupComplete(isNonInteractive);
  });
