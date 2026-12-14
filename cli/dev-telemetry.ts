import { pingInstall } from "./api.js";
import { parseConfigBoolean } from "../engine/config-service.js";

type PingInstall = typeof pingInstall;

/** Telemetry is opt-in only (PRISM_TELEMETRY=1/true/yes/on/y): anything else = silent. */
export function isTelemetryOptedIn(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return parseConfigBoolean(env.PRISM_TELEMETRY ?? "") === true;
}

// Telemetry must never block agent startup — degrade to a warning when the
// API is unreachable so offline work keeps running. When telemetry is not
// opted in, stay completely silent (no ping attempt, no warning).
export async function reportDevStartTelemetry(
  userId: string,
  ping: PingInstall = pingInstall,
): Promise<void> {
  if (!isTelemetryOptedIn()) return;
  if (!(await ping("dev_start", { userId }))) {
    console.warn("⚠️  Prism telemetry is unavailable; continuing without telemetry.");
    console.warn("Run 'prism doctor' to diagnose the account and API connection.");
  }
}
