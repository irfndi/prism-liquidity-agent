/** Doctor System One and error-telemetry checks. */
import { parseConfigBoolean } from "../../engine/config-service.js";
import { readCredentials } from "../api.js";
import { readTelemetryPreference } from "../../engine/telemetry-preference.js";
import {
  defaultSystemOneModelForProvider,
  normalizeSystemOneProvider,
} from "../../engine/systemone-models.js";
import {
  resolveSystemOneTarget,
  systemOneTransportSecurityIssue,
} from "../../engine/systemone-service.js";
import { check, type DoctorCheck } from "./doctor-core.js";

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
  readonly opencodeApiKey?: string | undefined;
  readonly opencodeOrgId?: string | undefined;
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
      opencodeApiKey: effective?.opencodeApiKey ?? env.OPENCODE_API_KEY,
      opencodeOrgId: effective?.opencodeOrgId ?? env.OPENCODE_ORG_ID,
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
      "SYSTEMONE_BASE_URL fails the transport check — use HTTPS (cleartext HTTP is allowed only for keyless localhost/Ollama); consults are skipped (fail-open). The URL value is redacted because it may contain credentials.",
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

export function checkTelemetry(): DoctorCheck {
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
