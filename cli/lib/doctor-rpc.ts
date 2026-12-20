/** Doctor RPC/network checks: RPC config, connectivity, keys, and public data. */
import bs58 from "bs58";
import {
  normalizeHeliusUrl,
  normalizeHeliusUrlList,
  parseRpcPoolUrls,
  resolveRpcFallbackUrl,
  isKeylessPublicRpcUrl,
  parseConfigBoolean,
} from "../../engine/config-service.js";
import { rpcUrlContainsSecret } from "../../engine/rpc-url.js";
import { SOL_MINT } from "../../engine/constants.js";
import { loadKeystoreSecretKeyBase58 } from "../../engine/wallet-keystore.js";
import { parseDefillamaCoinData } from "../../engine/defillama-service.js";
import { parseDexscreenerTokenPrices } from "../../engine/dexscreener-service.js";
import type { JsonValue } from "../../engine/services.js";
import {
  check,
  isPaperTrading,
  readRpcEnv,
  redactDoctorText,
  type DoctorCheck,
} from "./doctor-core.js";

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

export function checkRpc(): DoctorCheck {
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
        : "No SOLANA_RPC_URL or HELIUS_API_KEY configured — live trading requires an RPC provider (set SOLANA_RPC_URL or HELIUS_API_KEY and run 'prism setup --non-interactive')",
    );
  }
  const normalizedPrimary = normalizeHeliusUrl(effectivePrimary, helius).url;
  if (isKeylessPublicRpcUrl(normalizedPrimary)) {
    const heliusHint =
      helius && isNonHeliusPrimary(primary)
        ? " (HELIUS_API_KEY is set — unset SOLANA_RPC_URL to prefer Helius as the primary RPC)"
        : "";
    return check(
      "rpc",
      paperTrading ? "warn" : "fail",
      `Public Solana RPC is configured; use a paid/private provider for live trading${heliusHint}`,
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
      error: redactDoctorText(
        `Invalid JSON response: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      ),
    };
  }
  if (json.error) {
    return { ok: false, status, error: redactDoctorText(json.error.message ?? "RPC error") };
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

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/**
 * Transport safety for doctor RPC probes: the API key rides in the URL, so a
 * remote cleartext (http://) endpoint would send it in the first request
 * (`redirect: "error"` only prevents later hops). HTTPS is always safe; plain
 * HTTP is limited to explicitly supported credential-free loopback endpoints
 * (local validators).
 */
export function probeTransportError(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid RPC URL";
  }
  if (url.protocol === "https:") return null;
  if (url.protocol !== "http:") return `unsupported RPC URL scheme ${url.protocol} — use https://`;
  if (!isLoopbackHost(url.hostname)) {
    return "refusing to probe a remote cleartext HTTP RPC URL — credentials would be sent unencrypted; use https://";
  }
  if (rpcUrlContainsSecret(raw)) {
    return "refusing to probe a loopback RPC URL that embeds credentials over cleartext HTTP; use https://";
  }
  return null;
}

export async function probeRpcEndpoint(
  url: string,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const transportError = probeTransportError(url);
  if (transportError !== null) return { ok: false, status: 0, error: transportError };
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
      error: redactDoctorText(err instanceof Error ? err.message : String(err)),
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

export async function checkRpcConnectivity(): Promise<DoctorCheck> {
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
      `Primary RPC unreachable: ${primaryResult.error} — check SOLANA_RPC_URL/HELIUS_API_KEY and re-run 'prism setup --non-interactive'`,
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

export function checkWallet(): DoctorCheck {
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

export function checkPriceProviders(): DoctorCheck {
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

export async function checkPublicDataProviders(): Promise<DoctorCheck> {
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
