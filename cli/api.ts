import fs from "fs";
import path from "path";
import { getOrCreateInstallId } from "./install-id.js";
import { getCurrentVersion } from "../engine/version.js";
import { resolvePrismApiBaseUrl, resolvePrismCredentialsFile } from "../engine/paths.js";
import { requireSecureEndpointUrl } from "../engine/endpoint-url.js";
import { isFleetTelemetryEnabledForCategory } from "../engine/fleet-telemetry.js";

/**
 * Prism Cloud API base URL. The CLI has no AppConfig layer: load-env folds
 * .env into process.env at entry, and PRISM_API_URL is env-only (refused
 * from config.toml/DB), so process.env IS the layered value here.
 */
export function getApiBaseUrl(): string {
  const baseUrl = resolvePrismApiBaseUrl();
  if (baseUrl.length === 0) {
    throw new Error(
      "PRISM_API_URL is not configured. Set PRISM_API_URL to your Prism API base URL to use cloud features.",
    );
  }
  return requireSecureEndpointUrl(baseUrl, "PRISM_API_URL");
}

/** Credentials file path, resolved per call (PRISM_CREDENTIALS_FILE env wins). */
export function credentialsFilePath(): string {
  return resolvePrismCredentialsFile();
}

interface ApiResponse<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

export interface PrismCredentials {
  apiKey: string;
  userId: string;
  createdAt: string;
}

/** JSON-serializable request body for the Prism Cloud API. */
type JsonBody = Readonly<Record<string, string | number | boolean | null>>;

async function readSuccessBody<T>(response: Response): Promise<ApiResponse<T>> {
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const json = (await response.json()) as T;
  return { ok: true, status: response.status, data: json };
}

function buildPostInit(
  body: JsonBody,
  apiKey: string | undefined,
  signal: AbortSignal | undefined,
): RequestInit {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (apiKey) headers.set("Authorization", `Bearer ${apiKey}`);
  const init: RequestInit = { method: "POST", headers, body: JSON.stringify(body) };
  if (signal) init.signal = signal;
  return init;
}

export async function prismApiPost<T = unknown>(
  path: string,
  body: JsonBody,
  options: { apiKey?: string; signal?: AbortSignal } = {},
): Promise<ApiResponse<T>> {
  try {
    const response = await fetch(
      `${getApiBaseUrl()}${path}`,
      buildPostInit(body, options.apiKey, options.signal),
    );
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: `Prism API error: ${response.status} ${response.statusText}`,
      };
    }
    return readSuccessBody<T>(response);
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function prismApiGet<T = unknown>(
  path: string,
  options: { apiKey?: string } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {};
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
  try {
    const response = await fetch(`${getApiBaseUrl()}${path}`, { method: "GET", headers });
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: `Prism API error: ${response.status} ${response.statusText}`,
      };
    }
    return readSuccessBody<T>(response);
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export function readCredentials(): {
  apiKey: string;
  userId: string;
  createdAt: string;
} | null {
  try {
    const credentialsFile = credentialsFilePath();
    if (!fs.existsSync(credentialsFile)) return null;
    return JSON.parse(fs.readFileSync(credentialsFile, "utf-8"));
  } catch {
    return null;
  }
}

async function ensureCredentialsValid(apiKey: string): Promise<string | null> {
  const result = await prismApiPost("/v1/login", {}, { apiKey, signal: AbortSignal.timeout(5000) });
  if (result.ok) return null;
  return result.error ? ` ${result.error}` : "";
}

export async function requireRegistered(validate = false): Promise<PrismCredentials> {
  const credentials = readCredentials();
  if (!credentials?.apiKey || !credentials.userId) {
    throw new Error("Prism account required. Run 'prism register' first.");
  }
  if (!validate) return credentials;
  const detail = await ensureCredentialsValid(credentials.apiKey);
  if (detail !== null) {
    throw new Error(
      `Stored Prism credentials are invalid or unavailable. Run 'prism login'.${detail}`,
    );
  }
  return credentials;
}

export function writeCredentials(creds: {
  apiKey: string;
  userId: string;
  createdAt: string;
}): void {
  const credentialsFile = credentialsFilePath();
  const dir = path.dirname(credentialsFile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(credentialsFile, JSON.stringify(creds, null, 2), {
    mode: 0o600,
  });
  fs.chmodSync(credentialsFile, 0o600);
}

type InstallPingBody = {
  readonly installId: string;
  readonly event: string;
  readonly version: string;
  readonly channel: string;
  readonly platform: string;
  readonly arch: string;
  readonly runtime: "ts-bun";
  readonly mode: "paper" | "live";
};

interface PingRequestOptions {
  apiKey?: string;
  signal: AbortSignal;
}

function currentUsageMode(): "paper" | "live" {
  const raw = (process.env.PAPER_TRADING ?? "").trim().toLowerCase();
  return ["false", "0", "no", "n", "off"].includes(raw) ? "live" : "paper";
}

function buildPingBody(event: "install" | "setup" | "dev_start" | "register"): InstallPingBody {
  return {
    installId: getOrCreateInstallId(),
    event,
    version: getCurrentVersion(),
    channel: process.env.UPDATE_CHANNEL ?? "stable",
    platform: process.platform,
    arch: process.arch,
    runtime: "ts-bun",
    mode: currentUsageMode(),
  };
}

function isPingSkipped(
  storedApiKey: string | undefined,
  storedUserId: string | undefined,
  wantedUserId: string | undefined,
): boolean {
  // Anonymous opt-in pings are allowed for every event; only a stale
  // registered identity mismatch is skipped.
  if (wantedUserId !== undefined && storedApiKey !== undefined && storedUserId !== wantedUserId) {
    return true;
  }
  return false;
}

async function postPing(body: InstallPingBody, apiKey: string | undefined): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  const requestOptions: PingRequestOptions = { signal: controller.signal };
  if (apiKey) requestOptions.apiKey = apiKey;
  try {
    const result = await prismApiPost("/v1/installs/ping", body, requestOptions);
    return result.ok;
  } finally {
    clearTimeout(timeout);
  }
}

export function pingInstall(
  event: "install" | "setup" | "dev_start" | "register",
  options: { userId?: string } = {},
): Promise<boolean> {
  return (async () => {
    try {
      // local-first — pings stay offline unless PRISM_TELEMETRY is opted in
      // AND the independent `usage` consent category is enabled.
      if (!isFleetTelemetryEnabledForCategory(undefined, "usage", process.env)) return false;
      const credentials = readCredentials();
      if (isPingSkipped(credentials?.apiKey, credentials?.userId, options.userId)) return false;
      return postPing(buildPingBody(event), credentials?.apiKey);
    } catch {
      return false;
    }
  })();
}
