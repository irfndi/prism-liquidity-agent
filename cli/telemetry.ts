import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Command } from "commander";
import { resolveReportingActive } from "../engine/error-reporter.js";
import * as fleetTelemetry from "../engine/fleet-telemetry.js";
import {
  getTelemetryPreferencePath,
  readTelemetryPreference,
  writeTelemetryPreference,
  type TelemetryPreferenceWrite,
} from "../engine/telemetry-preference.js";

/**
 * `prism telemetry` — local-first, strictly opt-in fleet telemetry consent and
 * bounded NDJSON spool management. Nothing is uploaded unless the operator opts
 * in and configures a secure endpoint; `prism telemetry sync` performs an
 * explicit bounded upload. This CLI inspects/edits
 * `~/.config/prism/telemetry-consent.json`,
 * `~/.config/prism/telemetry-spool.ndjson`, and local previews/exports.
 */

const DESCRIPTION = "Manage local-first, opt-in fleet telemetry consent and spool";

interface JsonOption {
  readonly json?: boolean;
}

interface DisablePayload {
  readonly command: "disable";
  readonly category: fleetTelemetry.FleetTelemetryCategory | null;
  readonly disabledCategories: ReadonlyArray<fleetTelemetry.FleetTelemetryCategory>;
  readonly removedEntries: number;
  readonly spoolWiped: boolean;
  readonly spoolApplied: boolean;
  readonly droppedCorruptLines: number;
  readonly spoolError?: string;
  readonly errorReportingEnabled?: boolean;
  readonly preferencePath?: string;
  readonly consent: fleetTelemetry.FleetTelemetryConsent;
  readonly status: fleetTelemetry.FleetTelemetryStatus;
}

interface DisableOptionalFields {
  spoolError?: string;
  errorReportingEnabled?: boolean;
  preferencePath?: string;
}

interface DisableFailureInfo {
  readonly code: string;
  readonly message: string;
}

interface ResolvedDisableCategory {
  readonly ok: boolean;
  readonly category?: fleetTelemetry.FleetTelemetryCategory;
}

function resolveDisableCategory(
  options: JsonOption & { readonly category?: string },
): ResolvedDisableCategory {
  if (options.category === undefined) return { ok: true };
  const parsed = parseCategory(options.category);
  if (parsed === null) {
    fail(
      options.json === true,
      "disable",
      "invalid_category",
      `Unknown telemetry category '${options.category}'. Valid: ${categoryList()}`,
    );
    return { ok: false };
  }
  return { ok: true, category: parsed };
}

function disableFailureInfo(
  result: fleetTelemetry.FleetTelemetryDisableResult,
  category: fleetTelemetry.FleetTelemetryCategory | undefined,
  preferenceResult: TelemetryPreferenceWrite | null,
): DisableFailureInfo | null {
  if (!result.spoolApplied) {
    return {
      code: category === undefined ? "spool_wipe_failed" : "spool_purge_failed",
      message:
        `Failed to ${category === undefined ? "wipe" : "purge"} the telemetry spool: ` +
        `${result.error ?? "unknown error"}`,
    };
  }
  if (result.error !== undefined) {
    return {
      code: "consent_write_failed",
      message: `Failed to persist telemetry consent: ${result.error}`,
    };
  }
  if (preferenceResult !== null && !preferenceResult.ok) {
    return {
      code: "preference_write_failed",
      message:
        `Failed to write client error-reporting preference: ` +
        `${preferenceResult.error ?? "unknown error"}`,
    };
  }
  return null;
}

function buildDisablePayload(
  result: fleetTelemetry.FleetTelemetryDisableResult,
  category: fleetTelemetry.FleetTelemetryCategory | undefined,
  preferenceEnabled: boolean,
  preferencePath: string,
  status: fleetTelemetry.FleetTelemetryStatus,
): DisablePayload {
  const optional: DisableOptionalFields = {};
  if (result.error !== undefined) optional.spoolError = result.error;
  if (category === undefined) {
    optional.errorReportingEnabled = preferenceEnabled;
    optional.preferencePath = preferencePath;
  }
  return {
    command: "disable",
    category: category ?? null,
    disabledCategories: result.disabledCategories,
    removedEntries: result.removedEntries,
    spoolWiped: result.spoolWiped,
    spoolApplied: result.spoolApplied,
    droppedCorruptLines: result.droppedCorruptLines,
    consent: result.consent,
    status,
    ...optional,
  };
}

function reportDisableFailure(
  options: JsonOption,
  payload: DisablePayload,
  failure: DisableFailureInfo,
  category: fleetTelemetry.FleetTelemetryCategory | undefined,
  preferenceEnabled: boolean,
  preferencePath: string,
): void {
  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          code: failure.code,
          error: failure.message,
          ...payload,
        },
        null,
        2,
      ),
    );
  } else {
    console.error(`Fleet telemetry disable failed: ${failure.message}`);
    if (category === undefined) {
      console.log(
        `Client error reporting preference: ${
          preferenceEnabled ? "enabled" : "disabled"
        } (${preferencePath}).`,
      );
    }
  }
  process.exitCode = 1;
}

function reportDisableSuccess(
  options: JsonOption,
  payload: DisablePayload,
  result: fleetTelemetry.FleetTelemetryDisableResult,
  category: fleetTelemetry.FleetTelemetryCategory | undefined,
  preferencePath: string,
): void {
  if (options.json === true) {
    console.log(JSON.stringify({ ok: true, ...payload }, null, 2));
    return;
  }
  if (category === undefined) {
    console.log(
      `Disabled all fleet telemetry categories; wiped local spool ` +
        `(${result.removedEntries} event(s) removed).`,
    );
    console.log(`Client error reporting preference: disabled (${preferencePath}).`);
    return;
  }
  const corruptNote =
    result.droppedCorruptLines > 0
      ? ` Dropped ${result.droppedCorruptLines} corrupt spool line(s).`
      : "";
  console.log(
    `Disabled fleet telemetry category '${category}'; purged ` +
      `${result.removedEntries} spool event(s).${corruptNote}`,
  );
}

function parseCategory(raw: string | undefined): fleetTelemetry.FleetTelemetryCategory | null {
  if (raw === undefined) return null;
  const normalized = raw.trim().toLowerCase();
  for (const category of fleetTelemetry.FLEET_TELEMETRY_CATEGORIES) {
    if (category === normalized) return category;
  }
  return null;
}

function categoryList(): string {
  return fleetTelemetry.FLEET_TELEMETRY_CATEGORIES.join(" | ");
}

function fail(json: boolean, command: string, code: string, message: string): void {
  if (json) {
    console.log(JSON.stringify({ ok: false, command, code, error: message }, null, 2));
  } else {
    console.error(`Fleet telemetry ${command} failed: ${message}`);
  }
  process.exitCode = 1;
}

function formatStatusText(
  status: fleetTelemetry.FleetTelemetryStatus,
  preferenceEnabled: boolean,
  active: boolean,
): string {
  const lines = [
    "Prism fleet telemetry (local-first, opt-in)",
    `  Master opt-in (${status.masterEnvVar}): ${status.masterEnabled ? "on" : "off"}`,
    `  Install ID:     ${status.installId}`,
    `  Consent file:   ${status.consentPath}`,
    `  Spool:          ${status.spoolCount} event(s), ${status.spoolBytes} byte(s) (${status.spoolPath})`,
    `  Last sent:      ${status.lastSentAt ?? "never"}`,
    `  Network upload: ${status.networkUploadEnabled ? "configured (opt-in)" : "disabled"} (${status.uploadMode})`,
    `  Client error reporting (crashes): preference=${preferenceEnabled ? "enabled" : "disabled"} ` +
      `active=${active ? "enabled" : "disabled"} (${getTelemetryPreferencePath()})`,
    "  Categories:",
  ];
  for (const category of fleetTelemetry.FLEET_TELEMETRY_CATEGORIES) {
    const consent = status.categories[category] ? "yes" : "no";
    const effective = status.effectiveCategories[category] ? "active" : "inactive";
    lines.push(`    ${category}: consent=${consent} effective=${effective}`);
  }
  return lines.join("\n");
}

const statusCommand = new Command("status")
  .description(
    "Show fleet telemetry consent, spool, client error-reporting preference, and local-only status",
  )
  .option("-j, --json", "Emit JSON")
  .action((options: JsonOption) => {
    try {
      const status = fleetTelemetry.getTelemetryStatus(undefined, process.env);
      const preference = readTelemetryPreference();
      const errorReportingActive = resolveReportingActive(
        undefined,
        process.env.PRISM_ERROR_REPORTING,
        undefined,
      );
      if (options.json === true) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              command: "status",
              ...status,
              errorReportingPreferenceEnabled: preference.enabled,
              errorReportingActive,
              errorReportingPreferencePath: getTelemetryPreferencePath(),
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(formatStatusText(status, preference.enabled, errorReportingActive));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(options.json === true, "status", "status_failed", message);
    }
  });

const enableCommand = new Command("enable")
  .description(
    "Enable client error reporting (omit --category) or opt in one fleet telemetry category",
  )
  .option("--category <category>", `Category: ${categoryList()}`)
  .option("-j, --json", "Emit JSON")
  .action((options: JsonOption & { readonly category?: string }) => {
    if (options.category === undefined) {
      const preferencePath = getTelemetryPreferencePath();
      const result = writeTelemetryPreference(true);
      if (!result.ok) {
        fail(
          options.json === true,
          "enable",
          "preference_write_failed",
          `Failed to write client error-reporting preference: ${result.error ?? "unknown error"}`,
        );
        return;
      }
      if (options.json === true) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              command: "enable",
              scope: "error-reporting",
              errorReportingEnabled: true,
              preferencePath,
              fleetTelemetryNote:
                `Opt-in fleet telemetry categories require --category <name> ` +
                `(${categoryList()}); no fleet category was enabled.`,
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log("Client error reporting preference enabled.");
      console.log(`  Preference: ${preferencePath}`);
      console.log(
        `  Opt-in fleet telemetry categories require --category <name> ` +
          `(${categoryList()}); no fleet category was enabled.`,
      );
      return;
    }
    const category = parseCategory(options.category);
    if (category === null) {
      fail(
        options.json === true,
        "enable",
        "invalid_category",
        `Unknown telemetry category '${options.category}'. Valid: ${categoryList()}`,
      );
      return;
    }
    try {
      const consent = fleetTelemetry.enableTelemetryCategory(undefined, category);
      const status = fleetTelemetry.getTelemetryStatus(undefined, process.env);
      if (options.json === true) {
        console.log(
          JSON.stringify({ ok: true, command: "enable", category, consent, status }, null, 2),
        );
        return;
      }
      console.log(`Enabled fleet telemetry category '${category}' in local consent.`);
      console.log(`  Consent file: ${status.consentPath}`);
      console.log(
        `  Effective: ${status.effectiveCategories[category] ? "yes" : "no"} ` +
          `(set ${status.masterEnvVar}=1 to opt in; local-only spool)`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(options.json === true, "enable", "enable_failed", message);
    }
  });

const disableCommand = new Command("disable")
  .description(
    "Disable one category (purges its spool rows), or all categories (wipes spool + disables client error reporting)",
  )
  .option("--category <category>", `Category to disable (omit to disable all): ${categoryList()}`)
  .option("-j, --json", "Emit JSON")
  .action((options: JsonOption & { readonly category?: string }) => {
    const resolved = resolveDisableCategory(options);
    if (!resolved.ok) return;
    const category = resolved.category;
    try {
      const result = fleetTelemetry.disableTelemetry(undefined, category);
      const preferencePath = getTelemetryPreferencePath();
      const preferenceResult = category === undefined ? writeTelemetryPreference(false) : null;
      const status = fleetTelemetry.getTelemetryStatus(undefined, process.env);
      const preferenceEnabled = readTelemetryPreference().enabled;
      const payload = buildDisablePayload(
        result,
        category,
        preferenceEnabled,
        preferencePath,
        status,
      );
      const failure = disableFailureInfo(result, category, preferenceResult);
      if (failure !== null) {
        reportDisableFailure(
          options,
          payload,
          failure,
          category,
          preferenceEnabled,
          preferencePath,
        );
        return;
      }
      reportDisableSuccess(options, payload, result, category, preferencePath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(options.json === true, "disable", "disable_failed", message);
    }
  });

const previewCommand = new Command("preview")
  .description("Show the exact local payload (spool, or a synthetic sample when empty)")
  .option("-j, --json", "Emit JSON")
  .action((options: JsonOption) => {
    try {
      const payload = fleetTelemetry.previewTelemetryPayload(undefined, {
        nowMs: Date.now(),
      });
      if (options.json === true) {
        console.log(JSON.stringify({ ok: true, command: "preview", ...payload, payload }, null, 2));
        return;
      }
      console.log(
        `Fleet telemetry preview (source: ${payload.source}; local-only, nothing is uploaded)`,
      );
      console.log(JSON.stringify(payload, null, 2));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(options.json === true, "preview", "preview_failed", message);
    }
  });

const exportCommand = new Command("export")
  .description("Export the local fleet telemetry spool as NDJSON")
  .option("--out <path>", "Write NDJSON to a local file (mode 0600) instead of stdout")
  .action((options: { readonly out?: string }) => {
    try {
      const lines = fleetTelemetry.exportTelemetrySpool(undefined);
      const content = lines.length > 0 ? `${lines.join("\n")}\n` : "";
      if (options.out !== undefined) {
        const outPath = resolve(options.out);
        mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
        writeFileSync(outPath, content, { mode: 0o600 });
        chmodSync(outPath, 0o600);
        console.log(
          `Exported ${lines.length} fleet telemetry event(s) to ${outPath} (local NDJSON, mode 0600)`,
        );
        return;
      }
      if (content.length > 0) process.stdout.write(content);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Fleet telemetry export failed: ${message}`);
      process.exitCode = 1;
    }
  });

const rotateIdCommand = new Command("rotate-id")
  .description("Rotate the pseudonymous fleet telemetry install ID")
  .option("-j, --json", "Emit JSON")
  .action((options: JsonOption) => {
    try {
      const consent = fleetTelemetry.rotateInstallId(undefined);
      const status = fleetTelemetry.getTelemetryStatus(undefined, process.env);
      if (options.json === true) {
        console.log(
          JSON.stringify(
            { ok: true, command: "rotate-id", installId: consent.installId, consent, status },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`Rotated fleet telemetry install ID: ${consent.installId}`);
      console.log(`  Consent file: ${status.consentPath}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(options.json === true, "rotate-id", "rotate_failed", message);
    }
  });

function printSyncResult(json: boolean, result: fleetTelemetry.TelemetryUploadResult): void {
  if (json) {
    console.log(JSON.stringify({ command: "sync", ...result }, null, 2));
    return;
  }
  if (result.skipped) {
    console.log(`Fleet telemetry sync skipped (${result.reason ?? "not configured"}).`);
    return;
  }
  if (result.ok) {
    console.log(
      `Uploaded ${result.uploaded} fleet telemetry event(s); ${result.remaining} remaining.`,
    );
    return;
  }
  console.error(`Fleet telemetry sync failed: ${result.error ?? "unknown error"}`);
}

const syncCommand = new Command("sync")
  .description("Upload the local telemetry spool to the configured opt-in endpoint (fail-open)")
  .option("--endpoint <url>", "Explicit HTTPS upload endpoint (overrides env)")
  .option("-j, --json", "Emit JSON")
  .action(async (options: JsonOption & { readonly endpoint?: string }) => {
    try {
      const result = await fleetTelemetry.uploadTelemetrySpool(undefined, {
        endpoint: options.endpoint,
        env: process.env,
      });
      printSyncResult(options.json === true, result);
      if (!result.ok && !result.skipped) process.exitCode = 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(options.json === true, "sync", "sync_failed", message);
    }
  });

export const telemetryCommand = new Command("telemetry")
  .description(DESCRIPTION)
  .addCommand(statusCommand)
  .addCommand(enableCommand)
  .addCommand(disableCommand)
  .addCommand(previewCommand)
  .addCommand(exportCommand)
  .addCommand(syncCommand)
  .addCommand(rotateIdCommand);
