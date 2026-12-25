import { Effect, Layer } from "effect";
import { join } from "path";
import { existsSync, readFileSync } from "fs";
import { ConfigService } from "./config-service.js";
import {
  AlertService,
  DbService,
  type AlertApi,
  type AlertSeverity,
  type AlertType,
  type EngineAlert,
  type JsonValue,
} from "./services.js";
import { createLogger } from "./logger.js";
import {
  getPrismUserConfigDir,
  resolvePrismApiBaseUrl,
  resolvePrismCredentialsFile,
} from "./paths.js";
import { isSecureEndpointUrl } from "./endpoint-url.js";

const log = createLogger("alert-service");

const ALERT_POST_TIMEOUT_MS = 5_000;

// Cooldowns and the fee-milestone accumulator live in the SQLite metadata
// table so an engine restart does not reset throttling state.
const COOLDOWN_KEY_PREFIX = "alert_cooldown:";
const FEE_TOTAL_KEY = "alert_fee_total_usd";
const FEE_NEXT_MILESTONE_KEY = "alert_fee_next_milestone_usd";

function readPrismApiKey(configuredCredentialsFile?: string): string | null {
  try {
    const credentialsFile = resolvePrismCredentialsFile(configuredCredentialsFile);
    if (!existsSync(credentialsFile)) return null;
    const value: unknown = JSON.parse(readFileSync(credentialsFile, "utf-8"));
    if (
      value === null ||
      !(value instanceof Object) ||
      value instanceof Function ||
      !("apiKey" in value)
    ) {
      return null;
    }
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const key = (value as { apiKey: unknown }).apiKey;
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    return Object.prototype.toString.call(key) === "[object String]" && (key as string).length > 0
      ? // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
        (key as string)
      : null;
  } catch {
    return null;
  }
}

function readInstallId(): string | null {
  try {
    const installIdFile = join(getPrismUserConfigDir(), "install-id");
    if (!existsSync(installIdFile)) return null;
    const value = readFileSync(installIdFile, "utf-8").trim();
    return value.length >= 8 && value.length <= 128 ? value : null;
  } catch {
    return null;
  }
}

function cooldownKey(alert: EngineAlert): string {
  const base = `${COOLDOWN_KEY_PREFIX}${alert.type}:${alert.poolAddress ?? "global"}`;
  // Position-originated alerts throttle per position: two positions on the
  // same pool (e.g. a tight+wide pair) must not suppress each other's OOR.
  return alert.positionId !== undefined ? `${base}:${alert.positionId}` : base;
}

interface AlertBody {
  type: AlertType;
  severity: AlertSeverity;
  message: string;
  poolAddress?: string;
  positionId?: string;
  data?: JsonValue;
}

/** Builds the wire payload without conditional spreads or `undefined` keys. */
function buildAlertBody(alert: EngineAlert): AlertBody {
  const body: AlertBody = {
    type: alert.type,
    severity: alert.severity,
    message: alert.message,
  };
  if (alert.poolAddress !== undefined) body.poolAddress = alert.poolAddress;
  if (alert.positionId !== undefined) body.positionId = alert.positionId;
  if (alert.data !== undefined) body.data = alert.data;
  return body;
}

function parseNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Request headers; `X-Install-Id` is set only when an install id exists. */
/** Alert API headers: Content-Type + Bearer auth always sent; install id only when known. */
type AlertHeaders = {
  "Content-Type": string;
  Authorization: string;
  "X-Install-Id"?: string;
};

function postAlert(
  apiKey: string,
  installId: string | null,
  alert: EngineAlert,
  configuredApiBaseUrl?: string,
): Effect.Effect<void, never> {
  const baseUrl = resolvePrismApiBaseUrl(configuredApiBaseUrl).replace(/\/+$/, "");
  if (baseUrl.length === 0) {
    log.debug("Prism Cloud API not configured (PRISM_API_URL unset) — alert not sent", {
      type: alert.type,
    });
    return Effect.void;
  }
  if (!isSecureEndpointUrl(baseUrl)) {
    log.warn(
      "Refusing insecure PRISM_API_URL for alert delivery — https required (http only for loopback); alert not sent",
    );
    return Effect.void;
  }
  const headers: AlertHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
  if (installId) headers["X-Install-Id"] = installId;
  return Effect.tryPromise(() =>
    fetch(`${baseUrl}/v1/alerts`, {
      method: "POST",
      headers,
      body: JSON.stringify(buildAlertBody(alert)),
      signal: AbortSignal.timeout(ALERT_POST_TIMEOUT_MS),
    }),
  ).pipe(
    Effect.tap((response) =>
      response.ok
        ? Effect.void
        : Effect.sync(() =>
            log.warn("Alert POST rejected by API", {
              status: response.status,
              type: alert.type,
            }),
          ),
    ),
    Effect.catch((error) =>
      // Fail-open is the core contract: an alert delivery failure must never
      // block or fail a scan cycle.
      Effect.sync(() =>
        log.warn("Alert delivery failed (continuing)", {
          type: alert.type,
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
    ),
    Effect.asVoid,
  );
}

export const AlertLive: Layer.Layer<AlertService, never, DbService | ConfigService> = Layer.effect(
  AlertService,
  Effect.gen(function* () {
    const db = yield* DbService;
    const config = yield* ConfigService;

    const sendAlert: AlertApi["sendAlert"] = (alert) =>
      Effect.gen(function* () {
        if (!config.alertsEnabled) return;
        // Read per call: a SIGHUP hot reload mutates the shared config object,
        // so a layer-time snapshot would keep enforcing the restart-time cooldown.
        const cooldownMs = config.alertCooldownMinutes * 60_000;
        const key = cooldownKey(alert);
        const now = Date.now();
        const lastRaw = yield* db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)));
        const lastSent = parseNumber(lastRaw);
        if (lastSent !== null && now - lastSent < cooldownMs) return;

        const apiKey = readPrismApiKey(config.prismCredentialsFile);
        if (!apiKey) {
          // Local-first: unregistered installs keep alerts local (no network). Not an error.
          log.debug("Skipping cloud alert — no Prism credentials registered (local-first mode)", {
            type: alert.type,
          });
          return;
        }

        if (resolvePrismApiBaseUrl(config.prismApiUrl).length === 0) {
          // Local-first: cloud alerts need an explicit PRISM_API_URL; do not
          // consume a cooldown slot for an alert that is never delivered.
          log.debug("Skipping cloud alert — PRISM_API_URL not configured (local-first mode)", {
            type: alert.type,
          });
          return;
        }

        // Mark the attempt before POSTing: a flaky API must not retrigger the
        // same alert on every scan cycle (throttle beats delivery here).
        yield* db.setMetadata(key, String(now)).pipe(Effect.catch(() => Effect.void));

        yield* postAlert(apiKey, readInstallId(), alert, config.prismApiUrl);
      });

    const recordFeeClaim: AlertApi["recordFeeClaim"] = (poolAddress, feeUsd) =>
      Effect.gen(function* () {
        if (!config.alertsEnabled) return;
        if (!Number.isFinite(feeUsd) || feeUsd <= 0) return;

        const totalRaw = yield* db
          .getMetadata(FEE_TOTAL_KEY)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const total = (parseNumber(totalRaw) ?? 0) + feeUsd;
        yield* db.setMetadata(FEE_TOTAL_KEY, String(total)).pipe(Effect.catch(() => Effect.void));

        const nextRaw = yield* db
          .getMetadata(FEE_NEXT_MILESTONE_KEY)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        const nextMilestone = parseNumber(nextRaw) ?? config.alertFeeMilestoneUsd;
        if (total < nextMilestone) return;

        let following = nextMilestone;
        while (following <= total) {
          following += config.alertFeeMilestoneUsd;
        }
        const lastCrossed = following - config.alertFeeMilestoneUsd;
        const crossedCount = (following - nextMilestone) / config.alertFeeMilestoneUsd;
        yield* db
          .setMetadata(FEE_NEXT_MILESTONE_KEY, String(following))
          .pipe(Effect.catch(() => Effect.void));

        yield* sendAlert({
          type: "fee_milestone",
          severity: "info",
          message: `Cumulative fees claimed crossed $${lastCrossed.toFixed(2)} (total $${total.toFixed(2)})`,
          poolAddress,
          data: { totalFeesUsd: total, milestoneUsd: lastCrossed, crossedCount },
        });
      });

    return { sendAlert, recordFeeClaim };
  }),
);
