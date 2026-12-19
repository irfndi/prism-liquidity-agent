import { Command } from "commander";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "fs";
import { getCurrentVersion } from "../engine/version.js";
import { compareVersions } from "../engine/semver-utils.js";
import {
  getPrismConfigDir,
  getPrismDataDir,
  getPrismDbPath,
  getPrismEnvPath,
  getPrismLogsDir,
} from "../engine/paths.js";
import { isSourceInstall } from "../engine/install-method.js";
import { probeVecAvailability, vecRemediationHint, type VecProbeResult } from "../engine/db.js";
import {
  normalizeHeliusUrl,
  normalizeHeliusUrlList,
  maskHeliusUrl,
  parseRpcPoolUrls,
  resolveRpcFallbackUrl,
  isSolanaLabsPublicRpcUrl,
  parseConfigBoolean,
  KNOWN_CONFIG_KEYS,
  configWarnings,
  clearConfigWarnings,
  type ConfigWarning,
  ConfigService,
  ConfigLive,
  type AppConfig,
} from "../engine/config-service.js";
import { DB_CONFIG_KEYS } from "../engine/db-config.js";
import { diagnoseEntryCapConflicts, formatEntryCapConflict } from "../engine/config-conflicts.js";
import { shouldDiscoverPools } from "../engine/pool-policy.js";
import { loadConfigTomlValues, parseDotEnvText } from "../engine/config-toml.js";
import { loadKeystoreSecretKeyBase58 } from "../engine/wallet-keystore.js";
import { getApiBaseUrl, prismApiPost, readCredentials } from "./api.js";
import { readTelemetryPreference } from "../engine/telemetry-preference.js";
import { SOL_MINT } from "../engine/constants.js";
import { parseDefillamaCoinData } from "../engine/defillama-service.js";
import { parseDexscreenerTokenPrices } from "../engine/dexscreener-service.js";
import {
  defaultSystemOneModelForProvider,
  normalizeSystemOneProvider,
} from "../engine/systemone-models.js";
import {
  resolveSystemOneTarget,
  systemOneTransportSecurityIssue,
} from "../engine/systemone-service.js";
import type { JsonValue } from "../engine/services.js";
import { Effect } from "effect";
import bs58 from "bs58";

type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  readonly name: string;
  readonly status: DoctorStatus;
  readonly message: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly version: string;
  readonly checks: ReadonlyArray<DoctorCheck>;
}

interface DoctorOptions {
  fix?: boolean;
  json?: boolean;
  skipNetwork?: boolean;
}

function check(name: string, status: DoctorStatus, message: string): DoctorCheck {
  return { name, status, message };
}

// Unified boolean parsing (engine/config-service.ts): false/off/no/0/n = live;
// anything unrecognized falls back to the engine default (paper).
export function isPaperTrading(): boolean {
  return parseConfigBoolean(process.env.PAPER_TRADING ?? "") !== false;
}

interface RpcEnv {
  readonly primary: string;
  readonly helius: string;
  readonly fallback: string;
}

function readRpcEnv(): RpcEnv {
  return {
    primary: process.env.SOLANA_RPC_URL?.trim() ?? "",
    helius: process.env.HELIUS_API_KEY?.trim() ?? "",
    fallback: process.env.SOLANA_RPC_FALLBACK_URL?.trim() ?? "",
  };
}

function checkDirectory(name: string, directory: string, fix: boolean): DoctorCheck {
  try {
    if (!existsSync(directory)) {
      if (!fix) return check(name, "fail", `${directory} is missing; run prism doctor --fix`);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    if (fix) chmodSync(directory, 0o700);
    accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK);
    return check(name, "pass", `${directory} is present and writable`);
  } catch {
    return check(name, "fail", `${directory} is not writable`);
  }
}

function checkFileAccess(name: string, filePath: string): DoctorCheck {
  try {
    if (!existsSync(filePath)) return check(name, "fail", `${filePath} is missing`);
    const stats = statSync(filePath);
    if (!stats.isFile()) return check(name, "fail", `${filePath} is not a regular file`);
    accessSync(filePath, constants.R_OK);
    return check(name, "pass", `${filePath} is readable`);
  } catch {
    return check(name, "fail", `${filePath} is not readable`);
  }
}

async function checkRegistration(): Promise<DoctorCheck> {
  const credentials = readCredentials();
  if (!credentials?.apiKey || !credentials.userId) {
    return check(
      "registration",
      "warn",
      "No credentials found; running local-first (run prism register to enable cloud features)",
    );
  }
  const result = await prismApiPost(
    "/v1/login",
    {},
    {
      apiKey: credentials.apiKey,
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!result.ok) {
    return check(
      "registration",
      "warn",
      `Stored credentials could not be validated against ${getApiBaseUrl()}; continuing local-first`,
    );
  }
  return check("registration", "pass", `Registered user ${credentials.userId}`);
}

export function checkRuntime(): DoctorCheck {
  if (!globalThis.Bun) {
    return check(
      "runtime",
      "fail",
      `Bun runtime not detected (running under Node ${process.version})`,
    );
  }
  return compareVersions(Bun.version, "1.4.0") >= 0
    ? check("runtime", "pass", `Bun ${Bun.version}`)
    : check("runtime", "fail", `Bun ${Bun.version} is below 1.4.0`);
}

function effectiveRpcPool(primary: string, fallback: string, helius: string): string[] {
  return parseRpcPoolUrls(
    normalizeHeliusUrlList(primary, helius),
    normalizeHeliusUrlList(fallback, helius),
  );
}

function checkRpcPair(
  primary: string,
  fallback: string,
  helius: string,
  paperTrading: boolean,
): DoctorCheck {
  const pool = effectiveRpcPool(primary, fallback, helius);
  if (pool.length < 2) {
    return check(
      "rpc",
      paperTrading ? "warn" : "fail",
      paperTrading
        ? "Only one independent RPC provider configured"
        : "Live trading requires an independent fallback RPC provider",
    );
  }
  return check("rpc", "pass", `${pool.length} independent RPC providers configured`);
}

function checkRpc(): DoctorCheck {
  const { primary, helius, fallback } = readRpcEnv();
  const paperTrading = isPaperTrading();
  const effectivePrimary =
    primary || (helius ? `https://mainnet.helius-rpc.com/?api-key=${helius}` : "");
  if (!effectivePrimary) {
    // The engine defaults to the keyless public RPC, so this is warn-only
    // in paper; live still fails (a public-only pool is not live-grade).
    return check(
      "rpc",
      paperTrading ? "warn" : "fail",
      paperTrading
        ? "No SOLANA_RPC_URL or HELIUS_API_KEY configured — engine defaults to the keyless public RPC (rate-limited); run 'prism setup' to set a provider"
        : "No SOLANA_RPC_URL or HELIUS_API_KEY configured — live trading requires an RPC provider (run 'prism setup --non-interactive --rpc-url=<URL>')",
    );
  }
  const normalizedPrimary = normalizeHeliusUrl(effectivePrimary, helius).url;
  if (isSolanaLabsPublicRpcUrl(normalizedPrimary)) {
    return check(
      "rpc",
      paperTrading ? "warn" : "fail",
      "Public Solana RPC is configured; use a paid/private provider for live trading",
    );
  }
  const effectiveFallback = resolveRpcFallbackUrl(fallback, normalizedPrimary, false);
  return checkRpcPair(normalizedPrimary, effectiveFallback, helius, paperTrading);
}

async function readHealthPayload(
  res: Response,
  status: number,
): Promise<{ ok: boolean; status: number; error?: string }> {
  let json: { result?: unknown; error?: { message?: string } };
  try {
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    json = (await res.json()) as { result?: unknown; error?: { message?: string } };
  } catch (parseErr) {
    return {
      ok: false,
      status,
      error: maskHeliusUrl(
        `Invalid JSON response: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      ),
    };
  }
  if (json.error) {
    return { ok: false, status, error: maskHeliusUrl(json.error.message ?? "RPC error") };
  }
  if (json.result !== "ok") {
    return {
      ok: false,
      status,
      error: `getHealth returned unexpected result: ${JSON.stringify(json.result ?? null)}`,
    };
  }
  return { ok: true, status };
}

async function probeRpcEndpoint(
  url: string,
): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "prism-doctor", method: "getHealth" }),
      signal: AbortSignal.timeout(8_000),
      // The API key rides in the URL query string; never follow a redirect
      // that would forward it to another host.
      redirect: "error",
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: res.status, error: `HTTP ${res.status} — API key rejected` };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    return readHealthPayload(res, res.status);
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: maskHeliusUrl(err instanceof Error ? err.message : String(err)),
    };
  }
}

async function checkFallbackConnectivity(
  primary: string,
  fallback: string,
  helius: string,
): Promise<DoctorCheck> {
  const pool = effectiveRpcPool(primary, fallback, helius);
  const fallbacks = pool.slice(1);
  if (fallbacks.length === 0) {
    return check("rpc-connectivity", "pass", "Primary RPC endpoint reachable");
  }
  const results = await Promise.all(
    fallbacks.map(async (url) => ({ url, result: await probeRpcEndpoint(url) })),
  );
  const failed = results.filter(({ result }) => !result.ok);
  if (failed.length > 0) {
    const detail = failed
      .map(({ url, result }) => {
        const host = (() => {
          try {
            return new URL(url).hostname;
          } catch {
            return "invalid-url";
          }
        })();
        return `${host}: ${result.error}`;
      })
      .join("; ");
    return check(
      "rpc-connectivity",
      "warn",
      `Primary RPC reachable but fallback failed: ${detail}`,
    );
  }
  return check("rpc-connectivity", "pass", `${pool.length} RPC endpoints reachable`);
}

async function checkRpcConnectivity(): Promise<DoctorCheck> {
  const { primary, helius, fallback } = readRpcEnv();

  const effectivePrimary =
    primary || (helius ? `https://mainnet.helius-rpc.com/?api-key=${helius}` : "");

  if (!effectivePrimary) {
    return check("rpc-connectivity", "warn", "No RPC endpoint configured; skipping live probe");
  }

  const normalizedPrimary = normalizeHeliusUrl(effectivePrimary, helius).url;
  const primaryResult = await probeRpcEndpoint(normalizedPrimary);
  if (!primaryResult.ok) {
    return check(
      "rpc-connectivity",
      "fail",
      `Primary RPC unreachable: ${primaryResult.error} — run 'prism setup --non-interactive --rpc-url=<URL>' or check SOLANA_RPC_URL/HELIUS_API_KEY`,
    );
  }

  const effectiveFallback = resolveRpcFallbackUrl(fallback, normalizedPrimary, false);
  return checkFallbackConnectivity(normalizedPrimary, effectiveFallback, helius);
}

/** True when the configured primary RPC is a non-Helius endpoint. */
export function isNonHeliusPrimary(primary: string): boolean {
  const trimmed = primary.trim();
  if (trimmed === "") return false;
  try {
    const hostname = new URL(trimmed).hostname.toLowerCase();
    return hostname !== "helius-rpc.com" && !hostname.endsWith(".helius-rpc.com");
  } catch {
    return false;
  }
}

export async function checkHeliusApiKey(
  probe: typeof probeRpcEndpoint = probeRpcEndpoint,
): Promise<DoctorCheck> {
  const heliusKey = process.env.HELIUS_API_KEY?.trim() ?? "";
  if (!heliusKey) {
    return check("helius-api-key", "warn", "HELIUS_API_KEY not set; DAS price lookups disabled");
  }

  const url = `https://mainnet.helius-rpc.com/?api-key=${heliusKey}`;
  const result = await probe(url);
  if (!result.ok) {
    // A rejected Helius key only blocks trading when Helius IS the primary
    // RPC. With a non-Helius primary it is an optional DAS extra — warn.
    if (isNonHeliusPrimary(process.env.SOLANA_RPC_URL ?? "")) {
      return check(
        "helius-api-key",
        "warn",
        `HELIUS_API_KEY rejected by Helius (${result.error}) but the primary RPC is non-Helius; the key is optional`,
      );
    }
    return check("helius-api-key", "fail", `HELIUS_API_KEY rejected by Helius: ${result.error}`);
  }

  return check("helius-api-key", "pass", "Helius API key valid");
}

function checkWallet(): DoctorCheck {
  if (isPaperTrading()) {
    return check("wallet", "pass", "Paper trading is enabled; no private key required");
  }
  // Live trading signs with WALLET_PRIVATE_KEY, falling back to the local keystore the
  // engine also loads (see engine/config-service.ts), so either makes it usable.
  const walletKey = process.env.WALLET_PRIVATE_KEY?.trim() ?? "";
  if (walletKey !== "") {
    // Decode-validate (a garbage value previously PASSed and exploded at
    // first live signing): Solana keys are 32-byte seeds or 64-byte arrays.
    let valid = false;
    try {
      const bytes = bs58.decode(walletKey);
      valid = bytes.length === 32 || bytes.length === 64;
    } catch {
      valid = false;
    }
    return valid
      ? check("wallet", "pass", "Live trading wallet key is configured (WALLET_PRIVATE_KEY)")
      : check(
          "wallet",
          "fail",
          "WALLET_PRIVATE_KEY is set but is not a valid base58 Solana secret key (32 or 64 bytes decoded) — live signing would fail",
        );
  }
  if (loadKeystoreSecretKeyBase58() != null) {
    return check("wallet", "pass", "Live trading wallet key is configured (local keystore)");
  }
  return check(
    "wallet",
    "fail",
    "Live trading requires WALLET_PRIVATE_KEY or a generated wallet (prism wallet generate)",
  );
}

export function checkMemory(probe: () => VecProbeResult = probeVecAvailability): DoctorCheck {
  const result = probe();
  if (result.available) {
    return check(
      "memory",
      "pass",
      `sqlite-vec vector memory is available (loaded via ${result.source ?? "unknown"})`,
    );
  }
  const detail = result.error ? ` Last error: ${result.error}.` : "";
  return check(
    "memory",
    "fail",
    `sqlite-vec vector memory is unavailable; the engine will run with memory recall/recording silently disabled. ${vecRemediationHint()}${detail}`,
  );
}

export function checkNativeBindings(): DoctorCheck {
  // PASS (not warn): release bundles alias bigint-buffer to its pure-JS
  // entry and source runs filter the warning at startup, so this never
  // needs action — a permanent WARN here trains users to ignore doctor.
  return check(
    "native-bindings",
    "pass",
    "bigint-buffer uses its pure-JS fallback (bit-identical results); the startup warning is filtered — no action needed.",
  );
}

function checkPriceProviders(): DoctorCheck {
  const configured = [process.env.JUPITER_API_KEY, process.env.COINGECKO_API_KEY].filter((value) =>
    value?.trim(),
  ).length;
  return check(
    "prices",
    "pass",
    configured > 0
      ? `Price chain active with ${configured} optional provider key${configured === 1 ? "" : "s"}`
      : "Price chain active with public provider fallbacks",
  );
}

async function probePublicDataProvider(provider: {
  readonly name: string;
  readonly url: string;
  readonly parse: (body: JsonValue) => boolean;
}): Promise<{ readonly name: string; readonly ok: boolean; readonly status: number }> {
  try {
    const response = await fetch(provider.url, {
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
    });
    if (!response.ok) return { name: provider.name, ok: false, status: response.status };
    // SAFETY: The provider-specific parser validates this external JSON before domain use.
    const body = (await response.json()) as JsonValue;
    return { name: provider.name, ok: provider.parse(body), status: response.status };
  } catch {
    return { name: provider.name, ok: false, status: 0 };
  }
}

async function checkPublicDataProviders(): Promise<DoctorCheck> {
  const probes: Array<() => ReturnType<typeof probePublicDataProvider>> = [];
  if (parseConfigBoolean(process.env.DEFILLAMA_ENABLED ?? "") !== false) {
    probes.push(() =>
      probePublicDataProvider({
        name: "DefiLlama",
        url: `https://coins.llama.fi/prices/current/solana:${SOL_MINT}`,
        parse: (body) => parseDefillamaCoinData(body, [SOL_MINT]).size > 0,
      }),
    );
  }
  if (parseConfigBoolean(process.env.DEXSCREENER_ENABLED ?? "") !== false) {
    probes.push(() =>
      probePublicDataProvider({
        name: "DexScreener",
        url: `https://api.dexscreener.com/tokens/v1/solana/${SOL_MINT}`,
        parse: (body) => parseDexscreenerTokenPrices(body, [SOL_MINT]).size > 0,
      }),
    );
  }
  if (probes.length === 0)
    return check("public-data", "warn", "Secondary public data providers disabled");
  const results = await Promise.all(probes.map((probe) => probe()));
  const failed = results.filter((result) => !result.ok);
  if (failed.length > 0) {
    return check(
      "public-data",
      "warn",
      `Public data provider check failed: ${failed.map((result) => `${result.name} (${result.status || "network"})`).join(", ")}`,
    );
  }
  return check("public-data", "pass", `${results.length} keyless public data providers reachable`);
}

function resolveMarketScanFlag(
  envRaw: string | undefined,
  marketScanEnabled: boolean | undefined,
): boolean {
  if (envRaw !== undefined) {
    const parsed = parseConfigBoolean(envRaw);
    if (parsed !== undefined) return parsed;
  }
  return marketScanEnabled === true;
}

export const FALLEN_ANGEL_PREREQ_MESSAGE =
  "FALLEN_ANGEL_ENABLED has no effect until ENABLE_POOL_DISCOVERY=true (paper) or AUTONOMOUS_TOKEN_MODE!=off";

/**
 * FALLEN_ANGEL is an opt-in lane whose candidate feed is pool discovery:
 * enabling the lane without discovery/autonomous mode silently does nothing.
 * Pure display — doctor never auto-enables discovery.
 */
export function fallenAngelPrereqCheck(
  config: Parameters<typeof shouldDiscoverPools>[0] & { readonly fallenAngelEnabled?: boolean },
): DoctorCheck {
  if (config.fallenAngelEnabled !== true) {
    return check("fallen-angel-prereq", "pass", "Fallen-angel lane off (opt-in lane)");
  }
  if (shouldDiscoverPools(config)) {
    return check(
      "fallen-angel-prereq",
      "pass",
      "Fallen-angel lane on with its discovery prerequisite satisfied",
    );
  }
  return check("fallen-angel-prereq", "warn", FALLEN_ANGEL_PREREQ_MESSAGE);
}

/** Config parse warnings collected by the engine loader (visible in --json too). */
export function checkConfigWarnings(
  warnings: ReadonlyArray<ConfigWarning> = configWarnings,
): DoctorCheck {
  if (warnings.length === 0) {
    return check("config-warnings", "pass", "No config parse warnings");
  }
  const detail = warnings
    .map((w) => `${w.name}="${w.raw}" (applied ${String(w.applied)})`)
    .join("; ");
  return check(
    "config-warnings",
    "warn",
    `${warnings.length} config value(s) fell back to defaults: ${detail}`,
  );
}

export interface EntryCapDoctorConfig {
  readonly paperTrading: boolean;
  readonly paperPortfolioUsd: number;
  readonly entrySizeFloorUsd?: number | undefined;
  readonly minEntrySizeUsd?: number | undefined;
  readonly minEntrySizePct?: number | undefined;
  readonly maxOpenPositions?: number | undefined;
  readonly maxEntrySizeUsd: number;
  readonly maxEntrySizePct?: number | undefined;
  readonly maxPerPoolAllocationPct: number;
  readonly hotWindowEnabled?: boolean | undefined;
  readonly hotWindowEntrySizeUsd?: number | undefined;
  readonly hotWindowMinSharePct?: number | undefined;
  readonly hotWindowMaxSharePct?: number | undefined;
  readonly hotWindowMinPoolTvlUsd?: number | undefined;
  readonly hotWindowMaxPoolTvlUsd?: number | undefined;
  readonly launchScanEnabled?: boolean | undefined;
  readonly launchExecutionEnabled?: boolean | undefined;
  readonly launchPositionMaxSizeUsd?: number | undefined;
  readonly marketScanAllowMintAuthorityRunner?: boolean | undefined;
  readonly marketScanMintAuthorityRunnerMaxSizeUsd?: number | undefined;
}

function entryCapPassCheck(
  config: EntryCapDoctorConfig,
  minTicket: number,
  equityUsd: number | undefined,
): DoctorCheck {
  const pct = config.maxPerPoolAllocationPct;
  if (pct <= 0) {
    return check(
      "entry-cap",
      "pass",
      `MIN_ENTRY_SIZE_USD $${minTicket}: MAX_PER_POOL_ALLOCATION_PCT is 0 — allocation blocks every ENTER`,
    );
  }
  const requiredEquity = minTicket / pct;
  if (equityUsd !== undefined) {
    const effectiveCap = Math.min(config.maxEntrySizeUsd, equityUsd * pct);
    return check(
      "entry-cap",
      "pass",
      `MIN_ENTRY_SIZE_USD $${minTicket}: effective cap $${effectiveCap.toFixed(2)} at configured paper equity $${equityUsd.toFixed(2)} (needs equity >= $${requiredEquity.toFixed(2)})`,
    );
  }
  return check(
    "entry-cap",
    "pass",
    `MIN_ENTRY_SIZE_USD $${minTicket}: needs live equity >= $${requiredEquity.toFixed(2)} at ${(pct * 100).toFixed(0)}% allocation; run 'prism status' to check current equity`,
  );
}

/**
 * Entry-sizing config conflict check (diagnostic only; never changes limits).
 * Paper mode evaluates against PAPER_PORTFOLIO_USD. Live equity is not read by
 * the offline doctor — `prism status` and startup/cycle warnings cover the
 * live equity × allocation interaction.
 */
export function checkEntryCapConfig(config: EntryCapDoctorConfig): DoctorCheck {
  const minTicket = config.minEntrySizeUsd ?? 0;
  const minTicketPct = config.minEntrySizePct ?? 0;
  const equityUsd = config.paperTrading ? config.paperPortfolioUsd : undefined;
  const conflicts = diagnoseEntryCapConflicts({
    entrySizeFloorUsd: config.entrySizeFloorUsd,
    minEntrySizeUsd: minTicket,
    minEntrySizePct: minTicketPct,
    ...(config.maxOpenPositions !== undefined
      ? { maxOpenPositions: config.maxOpenPositions }
      : undefined),
    maxEntrySizeUsd: config.maxEntrySizeUsd,
    maxEntrySizePct: config.maxEntrySizePct,
    maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
    equityUsd,
    hotWindowEnabled: config.hotWindowEnabled,
    hotWindowEntrySizeUsd: config.hotWindowEntrySizeUsd,
    hotWindowMinSharePct: config.hotWindowMinSharePct,
    hotWindowMaxSharePct: config.hotWindowMaxSharePct,
    hotWindowMinPoolTvlUsd: config.hotWindowMinPoolTvlUsd,
    hotWindowMaxPoolTvlUsd: config.hotWindowMaxPoolTvlUsd,
    launchScanEnabled: config.launchScanEnabled,
    launchExecutionEnabled: config.launchExecutionEnabled,
    launchPositionMaxSizeUsd: config.launchPositionMaxSizeUsd,
    mintAuthorityRunnerEnabled: config.marketScanAllowMintAuthorityRunner,
    mintAuthorityRunnerMaxSizeUsd: config.marketScanMintAuthorityRunnerMaxSizeUsd,
  });
  if (conflicts.length > 0) {
    return check("entry-cap", "warn", conflicts.map(formatEntryCapConflict).join(" | "));
  }
  if (minTicket <= 0 && minTicketPct <= 0) {
    return check("entry-cap", "pass", "MIN_ENTRY_SIZE_USD / MIN_ENTRY_SIZE_PCT disabled (0)");
  }
  return entryCapPassCheck(config, minTicket, equityUsd);
}

export interface UnknownKeysByLayer {
  readonly layer: string;
  readonly keys: ReadonlyArray<string>;
}

/** Layer keys the engine never reads (not in the known registry or DB allowlist). */
export function findUnknownConfigKeys(
  layers: Readonly<Record<string, Iterable<string>>>,
  known: ReadonlySet<string>,
): UnknownKeysByLayer[] {
  const out: UnknownKeysByLayer[] = [];
  for (const [layer, keys] of Object.entries(layers)) {
    const unknown = [...keys].filter((k) => !known.has(k)).sort();
    if (unknown.length > 0) out.push({ layer, keys: unknown });
  }
  return out;
}

function checkUnknownConfigKeys(): DoctorCheck {
  try {
    const known = new Set<string>([...KNOWN_CONFIG_KEYS, ...DB_CONFIG_KEYS.map((s) => s.envKey)]);
    const envPath = getPrismEnvPath();
    const dotEnvKeys = existsSync(envPath)
      ? [...parseDotEnvText(readFileSync(envPath, "utf8")).keys()]
      : [];
    const tomlKeys = [...loadConfigTomlValues(getPrismConfigDir()).values.keys()];
    const unknown = findUnknownConfigKeys({ ".env": dotEnvKeys, "config.toml": tomlKeys }, known);
    if (unknown.length === 0) {
      return check("config-unknown-keys", "pass", "No unknown config keys in .env/config.toml");
    }
    const detail = unknown.map((u) => `${u.layer}: ${u.keys.join(", ")}`).join("; ");
    return check("config-unknown-keys", "warn", `Unknown keys (not read by engine): ${detail}`);
  } catch (err) {
    return check(
      "config-unknown-keys",
      "warn",
      `Could not scan config layers for unknown keys: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export /**
 * Validate that the FULL config actually loads (env + .env + DB sidecar
 * overrides, with every numeric clamp and structured warning), not just that
 * the .env file exists. This catches broken values that would otherwise only
 * surface at engine startup.
 */
interface LoadedDoctorConfig {
  readonly config: AppConfig | null;
  readonly error: unknown;
}

async function loadEffectiveDoctorConfig(): Promise<LoadedDoctorConfig> {
  clearConfigWarnings();
  try {
    const config = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* ConfigService;
        }),
        ConfigLive,
      ),
    );
    return { config, error: null };
  } catch (error) {
    return { config: null, error };
  }
}

async function checkConfig(loaded?: LoadedDoctorConfig): Promise<DoctorCheck[]> {
  try {
    const loadedConfig = loaded ?? (await loadEffectiveDoctorConfig());
    if (loadedConfig.config === null) throw loadedConfig.error;
    const config = loadedConfig.config;
    // MARKET_SCAN_* is forward-declared config that lands on AppConfig with
    // the market-scan feature branch; this base does not declare it. Report
    // the effective toggle with the engine's env > DB > default precedence:
    // the env var (.env already loaded at CLI start) first, then the
    // DB-sidecar override ConfigLive applied onto the loaded config.
    const envRaw = process.env.MARKET_SCAN_ENABLED;
    // The market-scan toggle is forward-declared config on the base AppConfig;
    // read it through a named view of the effective value rather than a
    // widened dictionary lookup.
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const configView = config as {
      readonly marketScanEnabled?: boolean;
      readonly fallenAngelEnabled?: boolean;
    };
    const marketScan = resolveMarketScanFlag(envRaw, configView.marketScanEnabled);
    const fallenAngel = configView.fallenAngelEnabled === true;
    return [
      check(
        "config-load",
        "pass",
        `Config loaded (scan=${config.scanIntervalMs}ms, maxPositions=${config.maxOpenPositions}, marketScan=${marketScan}, autonomousTokenMode=${config.autonomousTokenMode}, fallenAngel=${fallenAngel})`,
      ),
      fallenAngelPrereqCheck({
        enablePoolDiscovery: config.enablePoolDiscovery,
        paperTrading: config.paperTrading,
        autonomousTokenMode: config.autonomousTokenMode,
        fallenAngelEnabled: fallenAngel,
      }),
      checkEntryCapConfig({
        paperTrading: config.paperTrading,
        paperPortfolioUsd: config.paperPortfolioUsd,
        entrySizeFloorUsd: config.entrySizeFloorUsd,
        minEntrySizeUsd: config.minEntrySizeUsd,
        minEntrySizePct: config.minEntrySizePct,
        maxOpenPositions: config.maxOpenPositions,
        maxEntrySizeUsd: config.maxEntrySizeUsd,
        maxEntrySizePct: config.maxEntrySizePct,
        maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
        hotWindowEnabled: config.hotWindowEnabled,
        hotWindowEntrySizeUsd: config.hotWindowEntrySizeUsd,
        hotWindowMinSharePct: config.hotWindowMinSharePct,
        hotWindowMaxSharePct: config.hotWindowMaxSharePct,
        hotWindowMinPoolTvlUsd: config.hotWindowMinPoolTvlUsd,
        hotWindowMaxPoolTvlUsd: config.hotWindowMaxPoolTvlUsd,
        launchScanEnabled: config.launchScanEnabled,
        launchExecutionEnabled: config.launchExecutionEnabled,
        launchPositionMaxSizeUsd: config.launchPositionMaxSizeUsd,
        marketScanAllowMintAuthorityRunner: config.marketScanAllowMintAuthorityRunner,
        marketScanMintAuthorityRunnerMaxSizeUsd: config.marketScanMintAuthorityRunnerMaxSizeUsd,
      }),
      checkConfigWarnings(),
    ];
  } catch (error) {
    return [
      check("config-load", "fail", `Config failed to load: ${String(error)}`),
      checkConfigWarnings(),
    ];
  }
}

function collectLocalChecks(fix: boolean, sourceInstall: boolean): DoctorCheck[] {
  const repair = fix && !sourceInstall;
  const checks: DoctorCheck[] = [checkRuntime()];
  checks.push(checkDirectory("config-dir", getPrismConfigDir(), repair));
  checks.push(checkDirectory("data", getPrismDataDir(), repair));
  checks.push(checkDirectory("logs", getPrismLogsDir(), repair));

  const envPath = getPrismEnvPath();
  checks.push(
    existsSync(envPath)
      ? checkFileAccess("environment", envPath)
      : check("environment", "fail", `${envPath} is missing; run prism setup`),
  );
  checks.push(
    existsSync(getPrismDbPath())
      ? checkFileAccess("database", getPrismDbPath())
      : check("database", "warn", `${getPrismDbPath()} will be created on first run`),
  );
  checks.push(checkMemory());
  checks.push(checkNativeBindings());
  checks.push(checkUnknownConfigKeys());
  checks.push(checkRpc());
  return checks;
}

function isTruthyEnvFlag(raw: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((raw ?? "").trim().toLowerCase());
}

export interface DoctorSystemOneRuntimeConfig {
  readonly systemOneEnabled?: boolean | undefined;
  readonly systemOneProvider?: string | undefined;
  readonly systemOneModel?: string | undefined;
  readonly systemOneBaseUrl?: string | undefined;
  readonly systemOneApiKey?: string | undefined;
  readonly geminiApiKey?: string | undefined;
  readonly cloudflareAccountId?: string | undefined;
  readonly cloudflareApiToken?: string | undefined;
  readonly systemOneStressHalveEnabled?: boolean | undefined;
  readonly systemOneCacheTtlMs?: number | undefined;
  readonly paperTrading?: boolean | undefined;
}

// oxlint-disable-next-line complexity -- provider/live-halve/credential doctor branches.
export function checkSystemOne(
  env: Readonly<Record<string, string | undefined>> = process.env,
  effective?: DoctorSystemOneRuntimeConfig,
): DoctorCheck {
  const enabled =
    effective !== undefined
      ? effective.systemOneEnabled === true
      : isTruthyEnvFlag(env.SYSTEMONE_ENABLED);
  if (!enabled) {
    return check(
      "system-one",
      "pass",
      "Disabled by default (shadow consult off); set SYSTEMONE_ENABLED=true + CLOUDFLARE_ACCOUNT_ID/CLOUDFLARE_API_TOKEN in .env to enable",
    );
  }
  const rawProvider =
    (effective?.systemOneProvider ?? env.SYSTEMONE_PROVIDER ?? "cloudflare-workers-ai").trim() ||
    "cloudflare-workers-ai";
  const provider = normalizeSystemOneProvider(rawProvider);
  const modelRaw = (effective?.systemOneModel ?? env.SYSTEMONE_MODEL ?? "").trim();
  const model = modelRaw === "" ? defaultSystemOneModelForProvider(provider) : modelRaw;
  const baseUrl = (effective?.systemOneBaseUrl ?? env.SYSTEMONE_BASE_URL ?? "").trim();
  const target = resolveSystemOneTarget(
    {
      systemOneEnabled: true,
      systemOneProvider: rawProvider,
      systemOneModel: model,
      systemOneBaseUrl: baseUrl,
      systemOneApiKey: effective?.systemOneApiKey ?? env.SYSTEMONE_API_KEY,
      geminiApiKey: effective?.geminiApiKey ?? env.GEMINI_API_KEY,
      cloudflareAccountId: effective?.cloudflareAccountId ?? env.CLOUDFLARE_ACCOUNT_ID,
      cloudflareApiToken: effective?.cloudflareApiToken ?? env.CLOUDFLARE_API_TOKEN,
    },
    env,
  );
  const missing = target.missingCredentials;
  if (missing.length > 0) {
    return check(
      "system-one",
      "warn",
      `SYSTEMONE_ENABLED=true but ${missing.join(", ")} missing in .env — shadow consults are skipped (fail-open); add them to .env`,
    );
  }
  // Same transport check the request path applies before any provider call:
  // HTTPS everywhere, cleartext HTTP only for keyless loopback inference.
  if (systemOneTransportSecurityIssue(target) !== null) {
    return check(
      "system-one",
      "warn",
      `SYSTEMONE_BASE_URL=${baseUrl === "" ? "(provider default)" : baseUrl} fails the transport check — use HTTPS (cleartext HTTP is allowed only for keyless localhost/Ollama); consults are skipped (fail-open)`,
    );
  }
  const stressHalveEnabled =
    effective !== undefined
      ? effective.systemOneStressHalveEnabled === true
      : isTruthyEnvFlag(env.SYSTEMONE_STRESS_HALVE_ENABLED);
  const paperTrading =
    effective !== undefined
      ? effective.paperTrading !== false
      : parseConfigBoolean(env.PAPER_TRADING ?? "") !== false;
  if (stressHalveEnabled && !paperTrading) {
    return check(
      "system-one",
      "warn",
      `SYSTEMONE_STRESS_HALVE_ENABLED=true is paper-only and ignored in live mode (PAPER_TRADING=false); System One remains shadow-only`,
    );
  }
  const ttl =
    effective?.systemOneCacheTtlMs !== undefined
      ? String(effective.systemOneCacheTtlMs)
      : (env.SYSTEMONE_CACHE_TTL_MS ?? "2700000").trim();
  return check(
    "system-one",
    "pass",
    `Enabled (${model} via ${provider}, verdict-cache TTL ${ttl}ms)`,
  );
}

function checkTelemetry(): DoctorCheck {
  // Local-first: error telemetry is off unless PRISM_ERROR_REPORTING explicitly opts in.
  const cloudOptIn = parseConfigBoolean(process.env.PRISM_ERROR_REPORTING ?? "") === true;
  const telemetryEnabled = cloudOptIn && readTelemetryPreference().enabled;
  if (!telemetryEnabled) {
    return check(
      "error telemetry",
      "warn",
      "Disabled by default (local-first); set PRISM_ERROR_REPORTING=1 to opt in",
    );
  }
  if (readCredentials() === null) {
    return check(
      "error telemetry",
      "warn",
      "Enabled but not registered — error reports are queued until an API key is available",
    );
  }
  return check("error telemetry", "pass", "Enabled for registered agents");
}

async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const fix = options.fix === true;
  const checks = collectLocalChecks(fix, isSourceInstall(getPrismConfigDir()));
  const loadedConfig = await loadEffectiveDoctorConfig();
  if (options.skipNetwork === true) {
    // Offline/sandbox runs: live probes would FAIL on connectivity alone.
    // Report them as skipped warns so the local verdict stays meaningful.
    checks.push(
      check("rpc-connectivity", "warn", "Skipped (--skip-network)"),
      check("helius-api-key", "warn", "Skipped (--skip-network)"),
      check("public-data", "warn", "Skipped (--skip-network)"),
    );
  } else {
    const [rpcConnectivity, heliusApiKey] = await Promise.all([
      checkRpcConnectivity(),
      checkHeliusApiKey(),
    ]);
    checks.push(rpcConnectivity, heliusApiKey);
    checks.push(await checkPublicDataProviders());
  }
  checks.push(checkPriceProviders());
  checks.push(checkWallet());
  checks.push(checkSystemOne(process.env, loadedConfig.config ?? undefined));
  checks.push(...(await checkConfig(loadedConfig)));
  checks.push(await checkRegistration());
  checks.push(checkTelemetry());

  return {
    ok: checks.every((item) => item.status !== "fail"),
    version: getCurrentVersion(),
    checks,
  };
}

function formatCheckLine(item: DoctorCheck): string {
  const label = item.status === "pass" ? "PASS" : item.status === "warn" ? "WARN" : "FAIL";
  return `${label} ${item.name}: ${item.message}`;
}

function printHumanReport(report: DoctorReport): void {
  console.log(`Prism doctor ${report.version}`);
  for (const item of report.checks) console.log(formatCheckLine(item));
  console.log(report.ok ? "Doctor passed." : "Doctor found blocking issues.");
}

export const doctorCommand = new Command("doctor")
  .description("Validate Prism installation, registration, providers, and local state")
  .option("--fix", "Create missing Prism directories and repair permissions")
  .option("--json", "Print machine-readable JSON")
  .option("--skip-network", "Skip live network probes (RPC/Helius/public-data); local checks only")
  .action(async (options: DoctorOptions) => {
    const report = await runDoctor(options);
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printHumanReport(report);
    }
    if (!report.ok) process.exitCode = 1;
  });
