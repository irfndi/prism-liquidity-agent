import { pingInstall } from "./api.js";
import { isFleetTelemetryEnabledForCategory } from "../engine/fleet-telemetry.js";

type PingInstall = typeof pingInstall;

/**
 * Telemetry is opt-in only: BOTH `PRISM_TELEMETRY=1/true/yes/on/y` AND the
 * independent `usage` consent category must be enabled in the unified consent
 * store. Anything else is silent.
 */
export function isTelemetryOptedIn(
  env: Readonly<Record<string, string | undefined>> = process.env,
  stateDir?: string,
): boolean {
  return isFleetTelemetryEnabledForCategory(stateDir, "usage", env);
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
