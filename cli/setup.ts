import { Command } from "commander";
import * as p from "@clack/prompts";
import fs from "fs";
import { pingInstall, requireRegistered, type PrismCredentials } from "./api.js";
import {
  ensurePrismConfigDir,
  getPrismConfigDir,
  getPrismDataDir,
  getPrismEnvPath,
  getPrismDbPath,
  profileDbCollisionError,
} from "../engine/paths.js";
import { CONFIG_VERSION_MARKER, CURRENT_CONFIG_VERSION } from "../engine/config-service.js";
import { mergeEnvContent } from "./env-merge.js";
import { isValidSolanaPublicKey } from "../engine/solana-public-key.js";
import { rpcUrlContainsSecret } from "../engine/rpc-url.js";
import { parseDotEnvText } from "../engine/config-toml.js";
import {
  PRISM_TOML_SCHEMA_VERSION,
  prismTomlPath,
  serializeMergedTier0Toml,
  serializeTier0Toml,
} from "../engine/config/prism-toml.js";
import { expandTier0Preset, type RpcProvider } from "../engine/config/tier0.js";
import { DEFAULT_TIER0_PRESET } from "../engine/config/presets.js";
import bs58 from "bs58";

/** Bundled starting-point profiles `prism setup --preset <name>` can install. */
const SETUP_PRESETS = ["conservative", "balanced", "research"] as const;
type SetupPreset = (typeof SETUP_PRESETS)[number];
const SETUP_DEFAULT_PRESET: SetupPreset = DEFAULT_TIER0_PRESET;

/**
 * Parse the --preset flag: undefined when not requested, the preset name when
 * valid, null when the value is not one of SETUP_PRESETS.
 */
export function resolveSetupPreset(raw: string | undefined): SetupPreset | null | undefined {
  if (raw === undefined) return undefined;
  const name = raw.trim();
  return SETUP_PRESETS.find((preset) => preset === name) ?? null;
}

/** Which RPC relationship setup records in prism.toml `rpc.provider`. */
function resolveSetupRpcProvider(answers: SetupAnswers): RpcProvider {
  if (answers.rpcProvider !== undefined) return answers.rpcProvider;
  if (answers.rpcUrl.trim() !== "") return "custom";
  if (answers.heliusKey.trim() !== "") return "helius";
  return "keyless";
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
  preset?: string;
  dryRun?: boolean;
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
  riskPreset?: SetupPreset | undefined;
  rpcProvider?: RpcProvider | undefined;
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
    rpcProvider: undefined,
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

      riskPreset: () =>
        p.select<SetupPreset>({
          message: "Risk preset (written to prism.toml)",
          initialValue: SETUP_DEFAULT_PRESET,
          options: [
            {
              value: "conservative",
              label: "Conservative",
              hint: "smaller tickets, $100k TVL floor",
            },
            {
              value: "balanced",
              label: "Balanced (recommended)",
              hint: "market scan, paper-first",
            },
            { value: "research", label: "Research", hint: "all paper-only lanes on" },
          ],
        }),

      rpcProvider: () =>
        p.select<RpcProvider>({
          message: "RPC provider (recorded in prism.toml; secrets stay in .env)",
          initialValue:
            (process.env.HELIUS_API_KEY ?? "").trim() !== ""
              ? "helius"
              : (process.env.SOLANA_RPC_URL ?? "").trim() !== ""
                ? "custom"
                : "keyless",
          options: [
            { value: "keyless", label: "Keyless public RPC", hint: "fine for paper, rate-limited" },
            { value: "helius", label: "Helius", hint: "requires HELIUS_API_KEY" },
            { value: "custom", label: "Custom RPC", hint: "requires SOLANA_RPC_URL" },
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
  // SAFETY: the select prompts above resolve to their declared preset/provider literal types.
  const riskPreset = answers.riskPreset as SetupPreset;
  // SAFETY: the select prompt above resolves to its declared RpcProvider literal type.
  const rpcProvider = answers.rpcProvider as RpcProvider;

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
    riskPreset,
    rpcProvider,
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
  // Pool source policy lives in prism.toml (lanes.market_scan); discovery is
  // the legacy env prerequisite kept in .env when explicitly chosen.
  if (answers.poolSource === "discovery") lines.push("ENABLE_POOL_DISCOVERY=true");
  return lines;
}

interface SetupPrismValues {
  readonly values: Map<string, string>;
  readonly provider: RpcProvider;
  readonly preset: SetupPreset;
}

/** Tier 0 effective values setup writes to prism.toml (preset + answers). */
function buildPrismTomlValues(
  answers: SetupAnswers,
  preset: SetupPreset = answers.riskPreset ?? SETUP_DEFAULT_PRESET,
): SetupPrismValues {
  const values = new Map(expandTier0Preset(preset));
  values.set("PAPER_TRADING", String(answers.paperTrading));
  values.set("MARKET_SCAN_ENABLED", answers.poolSource === "market-scan" ? "true" : "false");
  return { values, provider: resolveSetupRpcProvider(answers), preset };
}

/** Fresh canonical prism.toml content from setup answers + preset. */
export function buildPrismTomlContent(
  answers: SetupAnswers,
  preset: SetupPreset = answers.riskPreset ?? SETUP_DEFAULT_PRESET,
): string {
  const { values, provider } = buildPrismTomlValues(answers, preset);
  return serializeTier0Toml({ preset, provider, values });
}

export function buildEnvContent(answers: SetupAnswers): string {
  const lines: string[] = [CONFIG_VERSION_MARKER(CURRENT_CONFIG_VERSION), "# RPC providers"];
  pushIfNonEmpty(lines, "HELIUS_API_KEY", answers.heliusKey);
  pushIfNonEmpty(lines, "SOLANA_RPC_URL", answers.rpcUrl);
  pushIfNonEmpty(lines, "SOLANA_RPC_FALLBACK_URL", answers.rpcFallbackUrl);
  pushIfNonEmpty(lines, "JUPITER_API_KEY", answers.jupiterApiKey);
  lines.push("", "# Wallet (optional — omitted while paper trading)");
  pushIfNonEmpty(lines, "WALLET_PRIVATE_KEY", answers.walletKey);
  lines.push(
    "",
    "# Trading mode + operator policy live in prism.toml (Tier 0); secrets stay here.",
  );
  if (answers.autoSwapEntry) lines.push("AUTO_SWAP_ENTRY=true");
  lines.push(
    "",
    "# Strategy defaults (commented out — engine defaults apply; uncomment to pin):",
    ...STRATEGY_DEFAULT_COMMENT_LINES,
    "",
    "# SQLite (explicit profile data dir + ledger path)",
    `PRISM_DATA_DIR=${escapeEnv(getPrismDataDir())}`,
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

export interface PrismTomlWritePlan {
  readonly path: string;
  readonly content: string;
  readonly shadowedWarnings: ReadonlyArray<string>;
  readonly schemaVersion: number;
}

type ParsedTomlDocument = ReturnType<typeof Bun.TOML.parse>;

function setupShadowWarnings(
  values: ReadonlyMap<string, string>,
  dotEnv: ReadonlyMap<string, string>,
): string[] {
  const warnings: string[] = [];
  for (const [key, value] of [...values.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const envValue = process.env[key];
    if (envValue !== undefined && envValue !== "" && envValue !== value) {
      warnings.push(`prism.toml shadows env: ${key} (env=${envValue}, prism.toml=${value})`);
    }
    const dotEnvValue = dotEnv.get(key);
    if (dotEnvValue !== undefined && dotEnvValue !== "" && dotEnvValue !== value) {
      warnings.push(`prism.toml shadows .env: ${key} (.env=${dotEnvValue}, prism.toml=${value})`);
    }
  }
  return warnings;
}

/** Compute prism.toml content (merging unknown existing keys) + shadow warnings. */
export function planPrismTomlWrite(
  answers: SetupAnswers,
  preset: SetupPreset = answers.riskPreset ?? SETUP_DEFAULT_PRESET,
): PrismTomlWritePlan {
  const configDir = getPrismConfigDir();
  const path = prismTomlPath(configDir);
  const existingText = fs.existsSync(path) ? fs.readFileSync(path, "utf-8") : null;
  let existingParsed: ParsedTomlDocument | null = null;
  if (existingText !== null) {
    try {
      existingParsed = Bun.TOML.parse(existingText);
    } catch {
      existingParsed = null;
    }
  }
  const { values, provider } = buildPrismTomlValues(answers, preset);
  const content =
    existingParsed === null
      ? buildPrismTomlContent(answers, preset)
      : serializeMergedTier0Toml(existingParsed, { preset, provider, values });

  const envPath = getPrismEnvPath();
  const dotEnv = fs.existsSync(envPath)
    ? parseDotEnvText(fs.readFileSync(envPath, "utf-8"))
    : new Map<string, string>();
  const shadowedWarnings = setupShadowWarnings(values, dotEnv);
  return { path, content, shadowedWarnings, schemaVersion: PRISM_TOML_SCHEMA_VERSION };
}

function writePrismTomlFile(plan: PrismTomlWritePlan): string | undefined {
  ensurePrismConfigDir();
  let backupPath: string | undefined;
  if (fs.existsSync(plan.path)) {
    const existing = fs.readFileSync(plan.path, "utf-8");
    backupPath = `${plan.path}.backup.${Date.now()}`;
    fs.writeFileSync(backupPath, existing, { mode: 0o600, flag: "wx" });
    fs.chmodSync(backupPath, 0o600);
    console.warn(`⚠ Existing prism.toml found. Backup created at: ${backupPath}`);
  }
  fs.writeFileSync(plan.path, plan.content, { mode: 0o600 });
  fs.chmodSync(plan.path, 0o600);
  return backupPath;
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

function validateSetupRpcProvider(answers: SetupAnswers): void {
  const provider = resolveSetupRpcProvider(answers);
  if (
    provider === "helius" &&
    answers.heliusKey.trim() === "" &&
    (process.env.HELIUS_API_KEY ?? "").trim() === ""
  ) {
    console.error(
      "Error: rpc.provider=helius requires HELIUS_API_KEY in .env/process env — set HELIUS_API_KEY or choose rpc.provider=keyless/custom.",
    );
    process.exit(1);
  }
  if (
    provider === "custom" &&
    answers.rpcUrl.trim() === "" &&
    (process.env.SOLANA_RPC_URL ?? "").trim() === ""
  ) {
    console.error(
      "Error: rpc.provider=custom requires SOLANA_RPC_URL in .env/process env — set SOLANA_RPC_URL or choose rpc.provider=keyless/helius.",
    );
    process.exit(1);
  }
}

// oxlint-disable-next-line complexity -- one branch per setup input/flag validation.
function validateSetupAnswers(answers: SetupAnswers, preset: SetupPreset): void {
  validateRpcUrlList("SOLANA_RPC_URL", answers.rpcUrl);
  validateRpcUrlList("SOLANA_RPC_FALLBACK_URL", answers.rpcFallbackUrl);
  if (preset === "research" && !answers.paperTrading) {
    console.error(
      "Error: the research preset is paper-only (trading.paper = false is refused) — keep paper trading on or choose conservative/balanced.",
    );
    process.exit(1);
  }
  if (!answers.paperTrading && answers.rpcUrl.trim() === "" && answers.heliusKey.trim() === "") {
    console.error(
      "Error: live trading (--no-paper-trading) requires an RPC — set SOLANA_RPC_URL or HELIUS_API_KEY in the environment.",
    );
    process.exit(1);
  }
  validateSetupRpcProvider(answers);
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
  const activePreset = preset ?? answers.riskPreset ?? SETUP_DEFAULT_PRESET;
  const lines = [
    `Config dir: ${getPrismConfigDir()}`,
    `Prism toml: ${prismTomlPath(getPrismConfigDir())}`,
    `Env path:   ${getPrismEnvPath()}`,
    `Data dir:   ${getPrismDataDir()}`,
    `DB path:    ${getPrismDbPath()}`,
    `RPC:        ${maskedRpcHost(answers)}`,
    `Mode:       ${answers.paperTrading ? "paper" : "live"}`,
    `Pool source: ${answers.poolSource}`,
    `Profile:    ${activePreset} preset in prism.toml`,
  ];
  if (answers.autoSwapEntry)
    lines.push("Auto-swap entry: AUTO_SWAP_ENTRY=true (live wallet funding)");
  lines.push("Next: prism doctor · prism dev");
  return lines;
}

function printSetupComplete(
  answers: SetupAnswers,
  isNonInteractive: boolean,
  preset: SetupPreset,
  prismPath: string,
  dryRun: boolean,
): void {
  if (!isNonInteractive) {
    p.note(
      [
        dryRun ? "Dry run — no files written" : `✓ .env and prism.toml (${prismPath}) written`,
        "",
        ...setupSummaryLines(answers, preset),
      ].join("\n"),
      "Setup complete",
    );
    p.outro("Happy rebalancing!");
  } else {
    console.log(
      dryRun ? `Dry run — would write .env and ${prismPath}` : `✓ .env and ${prismPath} written`,
    );
    for (const line of setupSummaryLines(answers, preset)) console.log(line);
  }
}

// oxlint-disable-next-line complexity -- setup wizard/flag validation + write orchestration.
async function runSetupAction(options: SetupOptions): Promise<void> {
  const isNonInteractive = options.nonInteractive === true;
  const resolvedPreset = resolveSetupPreset(options.preset);
  if (resolvedPreset === null) {
    console.error(
      `Error: invalid --preset "${options.preset}" (expected one of: ${SETUP_PRESETS.join("|")}).`,
    );
    process.exit(1);
  }
  if (resolvedPreset === "research" && options.paperTrading === false) {
    console.error(
      "Error: the research preset is paper-only (trading.paper = false is refused) — keep paper trading on or choose conservative/balanced.",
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
  const preset: SetupPreset = resolvedPreset ?? answers.riskPreset ?? SETUP_DEFAULT_PRESET;
  if (answers.riskPreset === undefined) answers.riskPreset = preset;
  validateSetupAnswers(answers, preset);

  const collision = profileDbCollisionError(getPrismConfigDir());
  if (collision !== null) {
    console.error(`Error: ${collision}`);
    process.exit(1);
  }

  const prismPlan = planPrismTomlWrite(answers, preset);
  for (const warning of prismPlan.shadowedWarnings) console.warn(`⚠ ${warning}`);

  if (options.dryRun === true) {
    console.log(
      `Dry run — would write ${getPrismEnvPath()} and ${prismPlan.path} (preset: ${preset}, schema_version: ${prismPlan.schemaVersion})`,
    );
    printSetupComplete(answers, isNonInteractive, preset, prismPlan.path, true);
    return;
  }
  writeEnvFile(buildEnvContent(answers));
  writePrismTomlFile(prismPlan);
  await pingInstall("setup", credentials ? { userId: credentials.userId } : {});
  printSetupComplete(answers, isNonInteractive, preset, prismPlan.path, false);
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
  .option("--preset <name>", "Tier 0 preset written to prism.toml: conservative|balanced|research")
  .option("--dry-run", "Print the planned .env/prism.toml writes and stop (writes nothing)")
  .option("--paper-trading", "Enable paper trading (default: true)")
  .option("--no-paper-trading", "Disable paper trading (live; requires a wallet key)")
  .addHelpText(
    "after",
    `
Opt-in lanes (FALLEN_ANGEL / HOT_WINDOW / LAUNCH / RUNNER) are profile-selected
only — enable via prism.toml (lanes.*), a preset, or MARKET_SCAN_*/LAUNCH_*
flags. Setup never enables them by default.
Starting-point presets: --preset conservative|balanced|research writes the
Tier 0 preset + operator choices to prism.toml (paper trading, market scan;
only research turns the speculative lanes on).
Secrets: env vars only (HELIUS_API_KEY, JUPITER_API_KEY, SOLANA_RPC_URL,
SOLANA_RPC_FALLBACK_URL); credential-bearing URLs are rejected in argv flags.
prism.toml never contains secrets or env-only/path keys.`,
  )
  .action(runSetupAction);
