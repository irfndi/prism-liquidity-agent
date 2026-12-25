/**
 * Local-first dead-man's-switch heartbeat client (#896 Phase 1).
 *
 * Strictly opt-in (`PRISM_HEARTBEAT_ENABLED=true` + a secure
 * `PRISM_HEARTBEAT_URL` or explicit `PRISM_API_URL`). Every call is fail-open:
 * a missing config, unreachable edge, timeout, or non-2xx response never
 * throws into the engine or blocks a scan cycle. Payloads carry only the
 * pseudonymous install id, mode, status, and version — never wallet, RPC,
 * balance, or PnL data.
 */

import { isSecureEndpointUrl } from "./endpoint-url.js";
import { getTelemetryConsent } from "./fleet-telemetry.js";
import { getCurrentVersion } from "./version.js";

const HEARTBEAT_ENABLED_ENV = "PRISM_HEARTBEAT_ENABLED";
const HEARTBEAT_URL_ENV = "PRISM_HEARTBEAT_URL";
const HEARTBEAT_INSTANCE_ID_ENV = "PRISM_HEARTBEAT_INSTANCE_ID";
const HEARTBEAT_TIMEOUT_MS = 5_000;

export type HeartbeatMode = "paper" | "live";
export type HeartbeatStatus = "running" | "stopped";

interface HeartbeatPayload {
  readonly instanceId: string;
  readonly mode: HeartbeatMode;
  readonly status: HeartbeatStatus;
  readonly version: string;
}

export interface HeartbeatPingOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly endpoint?: string | undefined;
  readonly instanceId?: string | undefined;
  readonly mode?: HeartbeatMode | undefined;
  readonly status?: HeartbeatStatus | undefined;
  readonly version?: string | undefined;
  readonly fetchImpl?: HeartbeatFetchLike;
  readonly timeoutMs?: number;
}

type HeartbeatFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface HeartbeatPingResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly reason?: string;
  readonly status?: number;
  readonly error?: string;
}

function truthyEnv(raw: string | undefined): boolean {
  return ["1", "true", "yes", "on", "y"].includes((raw ?? "").trim().toLowerCase());
}

function isHeartbeatEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return truthyEnv(env[HEARTBEAT_ENABLED_ENV]);
}

function trimToNull(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  return trimmed.length === 0 ? null : trimmed;
}

function secureUrlOrNull(raw: string): string | null {
  return isSecureEndpointUrl(raw) ? raw.replace(/\/+$/, "") : null;
}

/** Secure heartbeat endpoint: explicit URL wins, else PRISM_API_URL + /v1/heartbeat. */
function resolveHeartbeatEndpoint(
  env: Readonly<Record<string, string | undefined>> = process.env,
  explicitEndpoint?: string,
): string | null {
  const explicit = trimToNull(explicitEndpoint);
  if (explicit !== null) return secureUrlOrNull(explicit);
  const configured = trimToNull(env[HEARTBEAT_URL_ENV]);
  if (configured !== null) return secureUrlOrNull(configured);
  const apiUrl = trimToNull(env.PRISM_API_URL);
  if (apiUrl === null) return null;
  return secureUrlOrNull(`${apiUrl.replace(/\/+$/, "")}/v1/heartbeat`);
}

function resolveHeartbeatInstanceId(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const configured = (env[HEARTBEAT_INSTANCE_ID_ENV] ?? "").trim();
  if (configured.length >= 8 && configured.length <= 128) return configured;
  try {
    return getTelemetryConsent().installId;
  } catch {
    return null;
  }
}

function resolveMode(
  env: Readonly<Record<string, string | undefined>>,
  override: HeartbeatMode | undefined,
): HeartbeatMode {
  if (override !== undefined) return override;
  const paper = (env.PAPER_TRADING ?? "").trim().toLowerCase();
  return ["false", "0", "no", "n", "off"].includes(paper) ? "live" : "paper";
}

function buildHeartbeatPayload(
  instanceId: string,
  mode: HeartbeatMode,
  status: HeartbeatStatus,
  version: string,
): HeartbeatPayload {
  return { instanceId, mode, status, version };
}

type HeartbeatTarget =
  | { readonly skipped: true; readonly reason: string }
  | { readonly skipped: false; readonly endpoint: string; readonly payload: HeartbeatPayload };

function resolveHeartbeatTarget(
  options: HeartbeatPingOptions,
  env: Readonly<Record<string, string | undefined>>,
): HeartbeatTarget {
  if (!isHeartbeatEnabled(env)) return { skipped: true, reason: "disabled" };
  const endpoint = resolveHeartbeatEndpoint(env, options.endpoint);
  if (endpoint === null) return { skipped: true, reason: "no_secure_endpoint" };
  const instanceId = options.instanceId ?? resolveHeartbeatInstanceId(env);
  if (instanceId === null) return { skipped: true, reason: "no_instance_id" };
  return {
    skipped: false,
    endpoint,
    payload: buildHeartbeatPayload(
      instanceId,
      resolveMode(env, options.mode),
      options.status ?? "running",
      options.version ?? getCurrentVersion(),
    ),
  };
}

/**
 * Send one heartbeat ping. Never throws; returns `{ ok:false, skipped:true }`
 * when opt-in is off or no secure endpoint is configured.
 */
export async function sendHeartbeatPing(
  options: HeartbeatPingOptions = {},
): Promise<HeartbeatPingResult> {
  const env = options.env ?? process.env;
  try {
    const target = resolveHeartbeatTarget(options, env);
    if (target.skipped) return { ok: false, skipped: true, reason: target.reason };
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const response = await fetchImpl(target.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(target.payload),
      signal: AbortSignal.timeout(options.timeoutMs ?? HEARTBEAT_TIMEOUT_MS),
    });
    if (!response.ok) {
      return {
        ok: false,
        skipped: false,
        status: response.status,
        error: `heartbeat rejected: HTTP ${response.status}`,
      };
    }
    return { ok: true, skipped: false, status: response.status };
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
