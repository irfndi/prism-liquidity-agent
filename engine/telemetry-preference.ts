/**
 * Unified opt-in telemetry preference (#896 Phase 0).
 *
 * Strict default OFF: the legacy `telemetry-preference.json` default-true file
 * is gone. Error reporting is the `crashes` category of the single unified
 * consent store (`telemetry-consent.json`, managed by `fleet-telemetry.ts`),
 * and every category defaults to false. Missing/malformed consent resolves
 * fail-closed to disabled and never throws into the error reporter.
 */

import {
  getTelemetryConsentPath,
  readTelemetryConsent,
  setTelemetryCategoryConsent,
} from "./fleet-telemetry.js";
import { createLogger } from "./logger.js";

const log = createLogger("telemetry-preference");

const TELEMETRY_CRASHES_CATEGORY = "crashes" as const;

interface TelemetryPreference {
  readonly enabled: boolean;
  readonly updatedAt: string;
}

export interface TelemetryPreferenceWrite {
  readonly ok: boolean;
  readonly error?: string;
}

/** Path of the unified consent store backing the `crashes` preference. */
export function getTelemetryPreferencePath(): string {
  return getTelemetryConsentPath();
}

export function readTelemetryPreference(stateDir?: string): TelemetryPreference {
  try {
    const consent = readTelemetryConsent(stateDir);
    return {
      enabled: consent?.categories.crashes === true,
      updatedAt: consent?.updatedAt ?? new Date().toISOString(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`[telemetry] Failed to read consent; defaulting to disabled: ${message}`);
    return { enabled: false, updatedAt: new Date().toISOString() };
  }
}

export function writeTelemetryPreference(
  enabled: boolean,
  stateDir?: string,
): TelemetryPreferenceWrite {
  try {
    setTelemetryCategoryConsent(stateDir, TELEMETRY_CRASHES_CATEGORY, enabled);
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`[telemetry] Failed to write consent: ${message}`);
    return { ok: false, error: message };
  }
}
