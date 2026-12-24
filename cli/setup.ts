import { Command } from "commander";
import * as p from "@clack/prompts";
import fs from "fs";
import { pingInstall, requireRegistered, type PrismCredentials } from "./api.js";
import {
  ensurePrismConfigDir,
  getPrismConfigDir,
  getPrismEnvPath,
  getPrismDbPath,
} from "../engine/paths.js";
import { CONFIG_VERSION_MARKER, CURRENT_CONFIG_VERSION } from "../engine/config-service.js";
import { mergeEnvContent } from "./env-merge.js";
import { runProfileInstall } from "./lib/config-profile.js";
import { isValidSolanaPublicKey } from "../engine/solana-public-key.js";
import { rpcUrlContainsSecret } from "../engine/rpc-url.js";
import bs58 from "bs58";

/** Bundled starting-point profiles `prism setup --preset <name>` can install. */
export const SETUP_PRESETS = ["conservative", "balanced", "research"] as const;

/**
 * Parse the --preset flag: undefined when not requested, the preset name when
 * valid, null when the value is not one of SETUP_PRESETS.
 */
export function resolveSetupPreset(
  raw: string | undefined,
): (typeof SETUP_PRESETS)[number] | null | undefined {
  if (raw === undefined) return undefined;
  const name = raw.trim();
  return SETUP_PRESETS.find((preset) => preset === name) ?? null;
}

/** Parsed flags of the setup command (commander supplies the option bag). */
interface SetupOptions {
  nonInteractive?: boolean;
  rpcUrl?: string;
  rpcFallbackUrl?: string;
  walletKeyFile?: string;
  watchlist?: string;
  paperTrading?: boolean;
  poolSource?: string;
  autoSwapEntry?: boolean;
}

/**
 * Returns an actionable error when a CLI RPC URL carries credentials. Secret
 * flags are not accepted; keyed RPC URLs must come from SOLANA_RPC_URL /
 * SOLANA_RPC_FALLBACK_URL so keys never appear in process argv or shell history.
 */
export function cliRpcUrlSecretError(flag: string, value: string | undefined): string | null {
  if (value === undefined || value.trim() === "") return null;
  // A provider list is comma-separated; validate each leg separately so a
  // credential-bearing second URL cannot hide in the first URL's parsed path.
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (!entries.some((entry) => rpcUrlContainsSecret(entry, { requireCredentialEvidence: true }))) {
    return null;
  }
  const envName = flag === "--rpc-fallback-url" ? "SOLANA_RPC_FALLBACK_URL" : "SOLANA_RPC_URL";
  return `${flag} must not contain embedded credentials — pass the keyed URL via ${envName} instead of argv`;
}

export type PoolSource = "watchlist" | "discovery" | "market-scan";

/** Values collected from either the flag path or the interactive wizard. */
export interface SetupAnswers {
  heliusKey: string;
  walletKey: string;
  watchlistPools: string;
  paperTrading: boolean;
  rpcUrl: string;
  rpcFallbackUrl: string;
  jupiterApiKey: string;
  poolSource: PoolSource;
  autoSwapEntry: boolean;
}

/**
 * Resolve the pool source. Explicit flag wins; a non-empty watchlist implies
 * watchlist; otherwise market-scan (paper-first default). Returns null for an
 * invalid flag value so the caller can exit with the valid choices.
 * Discovery is NEVER selected implicitly — only via the flag or the prompt.
 */
export function resolvePoolSource(
  flag: string | undefined,
  watchlistPools: string,
  interactive?: PoolSource,
): PoolSource | null {
  if (flag !== undefined) {
    const f = flag.trim().toLowerCase();
    if (f === "watchlist" || f === "discovery" || f === "market-scan") return f;
    return null;
  }
  if (watchlistPools.trim() !== "") return "watchlist";
  return interactive ?? "market-scan";
}

/** Placeholder-looking Helius keys warn (they pass length checks, fail at the API). */
export function looksLikePlaceholderKey(key: string): boolean {
  return /^(test|dummy|placeholder|your[-_]|xxx+|<|changeme|example)/i.test(key.trim());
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
 * Explicit RPC URL only (flag, then env). Helius is a single source: when
 * only HELIUS_API_KEY is set, SOLANA_RPC_URL stays unset and the engine
 * derives the Helius endpoint. When neither is set, warn once — the engine
 * falls back to the keyless public RPC (rate-limited).
 */
function resolveNonInteractiveRpcUrl(
  flagUrl: string | undefined,
  envUrl: string | undefined,
  heliusKey: string,
): string {
  const rpcUrl = firstNonEmpty(flagUrl, envUrl);
  if (rpcUrl === "" && heliusKey === "") {
    console.error(
      "No RPC configured — engine will use the keyless public Solana RPC (rate-limited; " +
        "fine for paper, not for live). Set SOLANA_RPC_URL or HELIUS_API_KEY (env) or pass a keyless --rpc-url=<URL>.",
    );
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
  for (const [flag, value] of [
    ["--rpc-url", options.rpcUrl],
    ["--rpc-fallback-url", options.rpcFallbackUrl],
  ] as const) {
    const error = cliRpcUrlSecretError(flag, value);
    if (error !== null) {
      console.error(`Error: ${error}`);
      process.exit(1);
    }
  }
  const configuredHeliusKey = firstNonEmpty(undefined, process.env.HELIUS_API_KEY);
  const rpcUrl = resolveNonInteractiveRpcUrl(
    options.rpcUrl,
    process.env.SOLANA_RPC_URL,
    configuredHeliusKey,
  );
  const paperTrading = options.paperTrading !== false;
  const walletKey = readWalletKey(options);
  requireNonInteractiveWallet(paperTrading, walletKey);
  const watchlistPools = firstNonEmpty(options.watchlist, "");
  const poolSource = resolvePoolSource(options.poolSource, watchlistPools);
  if (poolSource === null) {
    console.error(
      `Error: invalid --pool-source "${options.poolSource}" (expected watchlist|discovery|market-scan).`,
    );
    process.exit(1);
  }

  return {
    heliusKey: configuredHeliusKey,
    walletKey,
    watchlistPools,
    paperTrading,
    rpcUrl,
    rpcFallbackUrl: firstNonEmpty(options.rpcFallbackUrl, process.env.SOLANA_RPC_FALLBACK_URL),
    jupiterApiKey: firstNonEmpty(undefined, process.env.JUPITER_API_KEY),
    poolSource,
    autoSwapEntry: options.autoSwapEntry === true,
  };
}

/** Coerce an interactive text answer to a string (blank when skipped). */
function toTextAnswer(value: string | symbol | undefined): string {
  // SAFETY: The @clack/prompts group resolves each answer to its prompt's primitive type, and onCancel exits before a symbol can reach this coercion.
  return (value as string) || "";
}

/** Interactive RPC URL: the explicit answer only (engine derives from HELIUS_API_KEY). */
function resolveInteractiveRpcUrl(rpcUrl: string, heliusKey: string): string {
  const resolved = rpcUrl.trim();
  if (resolved === "" && heliusKey.trim() === "") {
    p.log.warn(
      "No RPC configured — engine will use the keyless public Solana RPC (rate-limited). You can set a provider later in .env.",
    );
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
        p.password({
          message: "Jupiter API key (optional, improves price API limits; blank = public fallback)",
        }),

      walletKey: () =>
        p.password({
          message: "Wallet private key (optional, for live trading; blank = paper)",
        }),

      watchlistPools: () =>
        p.text({
          message: "Watchlist pools (comma-separated; leave blank and pick a pool source next)",
          placeholder: "ABC123...,DEF456...",
          initialValue: "",
        }),

      poolSource: () =>
        p.select<PoolSource>({
          message: "Pool source",
          initialValue: "market-scan",
          options: [
            {
              value: "market-scan",
              label: "Market scan (recommended, paper-first)",
              hint: "scans the Meteora universe automatically",
            },
            {
              value: "watchlist",
              label: "Watchlist only",
              hint: "only the pools entered above",
            },
            {
              value: "discovery",
              label: "Pool discovery (screener)",
              hint: "legacy screener discovery path",
            },
          ],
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
  const chosenSource = answers.poolSource;
  const poolSource = resolvePoolSource(undefined, watchlistPools, chosenSource) ?? "market-scan";

  return {
    heliusKey,
    walletKey,
    watchlistPools,
    paperTrading,
    rpcUrl,
    rpcFallbackUrl,
    jupiterApiKey,
    poolSource,
    autoSwapEntry: false,
  };
}

export const STRATEGY_DEFAULT_COMMENT_LINES: ReadonlyArray<string> = [
  "# SCAN_INTERVAL_MS=600000",
  "# MIN_POOL_TVL_USD=50000",
  "# MIN_FEE_IL_RATIO=1.2",
  "# TVL_DROP_EXIT_PCT=0.30",
  "# VOLUME_AUTH_THRESHOLD=0.70",
  "# MAX_OPEN_POSITIONS=3",
  "# CONFIDENCE_THRESHOLD=0.65",
  "# TRAILING_STOP_PCT=0.10",
];

/**
 * New `.env` content. Hygiene rules:
 * - Helius is the single source: only HELIUS_API_KEY is written for a Helius
 *   setup; an explicit custom SOLANA_RPC_URL is written only when given.
 * - Empty optional keys (fallback RPC, Jupiter key, wallet key) are omitted.
 * - No active strategy pins: engine defaults apply; the 8 former pins ship
 *   as a commented block.
 * - Pool source is explicit. Blank watchlist defaults to market-scan, never
 *   to discovery. ENABLE_POOL_DISCOVERY is written only for an explicit
 *   discovery choice — omitted otherwise, so env-merge preserves an
 *   explicitly-set existing value on re-run.
 */
function pushIfNonEmpty(lines: string[], key: string, value: string): void {
  if (value.trim() !== "") lines.push(`${key}=${escapeEnv(value)}`);
}

function poolSourceEnvLines(answers: SetupAnswers): string[] {
  const lines: string[] = [];
  pushIfNonEmpty(lines, "WATCHLIST_POOLS", answers.watchlistPools);
  if (answers.poolSource === "market-scan") lines.push("MARKET_SCAN_ENABLED=true");
  if (answers.poolSource === "discovery") lines.push("ENABLE_POOL_DISCOVERY=true");
  return lines;
}

export function buildEnvContent(answers: SetupAnswers): string {
  const lines: string[] = [CONFIG_VERSION_MARKER(CURRENT_CONFIG_VERSION), "# RPC providers"];
  pushIfNonEmpty(lines, "HELIUS_API_KEY", answers.heliusKey);
  pushIfNonEmpty(lines, "SOLANA_RPC_URL", answers.rpcUrl);
  pushIfNonEmpty(lines, "SOLANA_RPC_FALLBACK_URL", answers.rpcFallbackUrl);
  pushIfNonEmpty(lines, "JUPITER_API_KEY", answers.jupiterApiKey);
  lines.push("", "# Wallet (optional — omitted while paper trading)");
  pushIfNonEmpty(lines, "WALLET_PRIVATE_KEY", answers.walletKey);
  lines.push("", "# Trading mode", `PAPER_TRADING=${String(answers.paperTrading)}`);
  if (answers.autoSwapEntry) lines.push("AUTO_SWAP_ENTRY=true");
  lines.push(
    "",
    "# Strategy defaults (commented out — engine defaults apply; uncomment to pin):",
    ...STRATEGY_DEFAULT_COMMENT_LINES,
    "",
    "# SQLite",
    `SQLITE_DB_PATH=${escapeEnv(getPrismDbPath())}`,
    "",
    "",
    "# System One shadow judgments (optional multi-provider decision model, default off)",
    "# Uncomment to enable: SYSTEMONE_ENABLED=true + provider creds.",
    "# Providers: cloudflare-workers-ai (Clef-2, default), gemini-decisions (Decision 2),",
    "# opencode-go (Gemini Decision 2 via OpenCode Go subscription; OPENCODE_API_KEY),",
    "# systemone-compat (TypeSafe/OpenRouter/Ollama; set SYSTEMONE_BASE_URL + SYSTEMONE_API_KEY).",
    "#SYSTEMONE_ENABLED=false",
    "#SYSTEMONE_PROVIDER=cloudflare-workers-ai",
    "#SYSTEMONE_MODEL=clef-2",
    "#CLOUDFLARE_ACCOUNT_ID=",
    "#CLOUDFLARE_API_TOKEN=",
    "#GEMINI_API_KEY=",
    "#OPENCODE_API_KEY=",
    "#OPENCODE_ORG_ID=",
    "#SYSTEMONE_API_KEY=",
    "#SYSTEMONE_CACHE_TTL_MS=2700000",
    "",
    "# External harness proposals (prism propose / prism mcp)",
    "#AGENT_PROPOSAL_MODE=autonomous",
    "",
    "# Pools",
    ...poolSourceEnvLines(answers),
  );
  return lines.join("\n");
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
function validateRpcUrlList(label: string, urls: string): void {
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

function validateWatchlistEntries(pools: string): void {
  for (const entry of pools
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (!isValidSolanaPublicKey(entry)) {
      console.error(`Error: WATCHLIST_POOLS entry is not a valid Solana public key: ${entry}`);
      process.exit(1);
    }
  }
}

function validateLiveWalletKey(answers: SetupAnswers): void {
  // Live signing needs a decodable bs58 secret (32-byte seed or 64-byte array).
  if (answers.paperTrading || answers.walletKey.trim() === "") return;
  let valid = false;
  try {
    const bytes = bs58.decode(answers.walletKey.trim());
    valid = bytes.length === 32 || bytes.length === 64;
  } catch {
    valid = false;
  }
  if (!valid) {
    console.error(
      "Error: wallet key is not a valid base58 Solana secret key (32 or 64 bytes decoded).",
    );
    process.exit(1);
  }
}

function validateSetupAnswers(answers: SetupAnswers): void {
  validateRpcUrlList("SOLANA_RPC_URL", answers.rpcUrl);
  validateRpcUrlList("SOLANA_RPC_FALLBACK_URL", answers.rpcFallbackUrl);
  if (!answers.paperTrading && answers.rpcUrl.trim() === "" && answers.heliusKey.trim() === "") {
    console.error(
      "Error: live trading (--no-paper-trading) requires an RPC — set SOLANA_RPC_URL or HELIUS_API_KEY in the environment.",
    );
    process.exit(1);
  }
  validateWatchlistEntries(answers.watchlistPools);
  if (answers.poolSource === "watchlist" && answers.watchlistPools.trim() === "") {
    console.error(
      "Error: pool source 'watchlist' requires at least one pool — pass --watchlist=<POOL,...> or choose --pool-source=market-scan.",
    );
    process.exit(1);
  }
  if (answers.heliusKey.trim() !== "" && looksLikePlaceholderKey(answers.heliusKey)) {
    console.warn(
      "Warning: HELIUS_API_KEY looks like a placeholder — replace it with a real key or RPC calls will fail.",
    );
  }
  validateLiveWalletKey(answers);
}

/** RPC host for the completion summary — hostname only, never the API key. */
export function maskedRpcHost(answers: SetupAnswers): string {
  if (answers.rpcUrl.trim() !== "") {
    try {
      return new URL(answers.rpcUrl.trim()).hostname;
    } catch {
      return "custom RPC (unparseable)";
    }
  }
  if (answers.heliusKey.trim() !== "") return "mainnet.helius-rpc.com (via HELIUS_API_KEY)";
  return "public Solana RPC (keyless, rate-limited)";
}

/** Completion-summary lines: where things landed and what to run next. */
export function setupSummaryLines(answers: SetupAnswers, preset?: string): string[] {
  const lines = [
    `Config dir: ${getPrismConfigDir()}`,
    `Env path:   ${getPrismEnvPath()}`,
    `DB path:    ${getPrismDbPath()}`,
    `RPC:        ${maskedRpcHost(answers)}`,
    `Mode:       ${answers.paperTrading ? "paper" : "live"}`,
    `Pool source: ${answers.poolSource}`,
    preset === undefined
      ? `Profile:    engine defaults (prism config profile ${SETUP_PRESETS.join("|")} for a preset)`
      : `Profile:    ${preset} preset installed as config.toml`,
  ];
  if (answers.autoSwapEntry)
    lines.push("Auto-swap entry: AUTO_SWAP_ENTRY=true (live wallet funding)");
  lines.push("Next: prism doctor · prism dev");
  return lines;
}

function printSetupComplete(
  answers: SetupAnswers,
  isNonInteractive: boolean,
  preset?: string,
): void {
  if (!isNonInteractive) {
    p.note(
      ["✓ .env created", "", ...setupSummaryLines(answers, preset)].join("\n"),
      "Setup complete",
    );
    p.outro("Happy rebalancing!");
  } else {
    console.log("✓ .env created");
    for (const line of setupSummaryLines(answers, preset)) console.log(line);
  }
}

export const setupCommand = new Command("setup")
  .description("Configure Prism trading agent")
  .option("--non-interactive", "Run without prompts (for agents/CI)")
  .option(
    "--rpc-url <url>",
    "Primary keyless Solana RPC URL (comma-separated for multiple providers; keyed URLs must use SOLANA_RPC_URL env)",
  )
  .option(
    "--pool-source <source>",
    "Pool source: watchlist|discovery|market-scan (blank watchlist defaults to market-scan)",
  )
  .option(
    "--auto-swap-entry",
    "Enable auto-swap entry funding for live wallets (AUTO_SWAP_ENTRY=true; default off)",
  )
  .option(
    "--rpc-fallback-url <url>",
    "Optional keyless fallback RPC URL(s) (comma-separated; keyed URLs must use SOLANA_RPC_FALLBACK_URL env)",
  )
  .option("--wallet-key-file <path>", "Path to Solana wallet keypair file (optional)")
  .option("--watchlist <pools>", "Comma-separated pool addresses")
  .option(
    "--preset <name>",
    "Install a bundled starting-point profile as config.toml: conservative|balanced|research",
  )
  .option("--paper-trading", "Enable paper trading (default: true)")
  .option("--no-paper-trading", "Disable paper trading (live; requires a wallet key)")
  .addHelpText(
    "after",
    `
Opt-in lanes (FALLEN_ANGEL / HOT_WINDOW / LAUNCH / RUNNER) are profile-selected
only — enable via a profile (prism config profile ...) or MARKET_SCAN_*/LAUNCH_*
flags. Setup never enables them by default.
Starting-point presets: --preset conservative|balanced|research installs
profiles/<name>.toml as config.toml (paper trading, market scan; only research
turns the speculative lanes on).
Secrets: env vars only (HELIUS_API_KEY, JUPITER_API_KEY, SOLANA_RPC_URL,
SOLANA_RPC_FALLBACK_URL); credential-bearing URLs are rejected in argv flags.`,
  )
  .action(async (options) => {
    const isNonInteractive = options.nonInteractive;
    const preset = resolveSetupPreset(options.preset);
    if (preset === null) {
      console.error(
        `Error: invalid --preset "${options.preset}" (expected one of: ${SETUP_PRESETS.join("|")}).`,
      );
      process.exit(1);
    }
    // AX P0-4: never hang an agent/CI job on the interactive wizard.
    if (!isNonInteractive && !process.stdin.isTTY) {
      console.error(
        "Error: stdin is not a terminal — interactive setup would hang. " +
          "Run: prism setup --non-interactive [--pool-source=market-scan] [--rpc-url=<keyless URL>] [--wallet-key-file=<PATH>] [--no-paper-trading]",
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
    if (preset !== undefined) {
      const installed = runProfileInstall(preset, {});
      if (!installed.ok) {
        console.error(installed.messages.join("\n"));
        process.exit(1);
      }
    }
    await pingInstall("setup", credentials ? { userId: credentials.userId } : {});
    printSetupComplete(answers, isNonInteractive, preset);
  });
