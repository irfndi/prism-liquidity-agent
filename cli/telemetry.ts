import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Command } from "commander";
import { resolveReportingActive } from "../engine/error-reporter.js";
import * as fleetTelemetry from "../engine/fleet-telemetry.js";
import {
  getTelemetryPreferencePath,
  writeTelemetryPreference,
} from "../engine/telemetry-preference.js";

/**
 * `prism telemetry` — local-first, strictly opt-in fleet telemetry consent and
 * bounded NDJSON spool management. Nothing is ever uploaded: this CLI only
 * inspects/edits `~/.config/prism/telemetry-consent.json`,
 * `~/.config/prism/telemetry-spool.ndjson`, and local previews/exports.
 */

const DESCRIPTION = "Manage local-first, opt-in fleet telemetry consent and spool";

interface JsonOption {
  readonly json?: boolean;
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

function formatStatusText(status: fleetTelemetry.FleetTelemetryStatus): string {
  const errorTelemetryEnabled = resolveReportingActive(
    undefined,
    process.env.PRISM_ERROR_REPORTING,
    undefined,
  );
  const lines = [
    "Prism fleet telemetry (local-first, opt-in)",
    `  Master opt-in (${status.masterEnvVar}): ${status.masterEnabled ? "on" : "off"}`,
    `  Install ID:     ${status.installId}`,
    `  Consent file:   ${status.consentPath}`,
    `  Spool:          ${status.spoolCount} event(s), ${status.spoolBytes} byte(s) (${status.spoolPath})`,
    `  Last sent:      ${status.lastSentAt ?? "never"}`,
    `  Network upload: ${status.networkUploadEnabled ? "enabled" : "disabled"} (${status.uploadMode})`,
    `  Client errors:  ${errorTelemetryEnabled ? "enabled" : "disabled"} (${getTelemetryPreferencePath()})`,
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
  .description("Show fleet telemetry consent, spool, and local-only status")
  .option("-j, --json", "Emit JSON")
  .action((options: JsonOption) => {
    try {
      const status = fleetTelemetry.getTelemetryStatus(undefined, process.env);
      if (options.json === true) {
        console.log(JSON.stringify({ ok: true, command: "status", ...status }, null, 2));
        return;
      }
      console.log(formatStatusText(status));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(options.json === true, "status", "status_failed", message);
    }
  });

const enableCommand = new Command("enable")
  .description("Opt in one fleet telemetry category in local consent")
  .option("--category <category>", `Category: ${categoryList()}`)
  .option("-j, --json", "Emit JSON")
  .action((options: JsonOption & { readonly category?: string }) => {
    if (options.category === undefined) {
      fail(
        options.json === true,
        "enable",
        "missing_category",
        `enable requires --category (${categoryList()})`,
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
  .description("Disable one category (purges its spool rows) or all categories (wipes spool)")
  .option("--category <category>", `Category to disable (omit to disable all): ${categoryList()}`)
  .option("-j, --json", "Emit JSON")
  .action((options: JsonOption & { readonly category?: string }) => {
    let category: fleetTelemetry.FleetTelemetryCategory | undefined;
    if (options.category !== undefined) {
      const parsed = parseCategory(options.category);
      if (parsed === null) {
        fail(
          options.json === true,
          "disable",
          "invalid_category",
          `Unknown telemetry category '${options.category}'. Valid: ${categoryList()}`,
        );
        return;
      }
      category = parsed;
    }
    try {
      const result = fleetTelemetry.disableTelemetry(undefined, category);
      const status = fleetTelemetry.getTelemetryStatus(undefined, process.env);
      if (options.json === true) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              command: "disable",
              category: category ?? null,
              disabledCategories: result.disabledCategories,
              removedEntries: result.removedEntries,
              spoolWiped: result.spoolWiped,
              consent: result.consent,
              status,
            },
            null,
            2,
          ),
        );
        return;
      }
      if (category === undefined) {
        void writeTelemetryPreference(false);
        console.log(
          `Disabled all fleet telemetry categories; wiped local spool ` +
            `(${result.removedEntries} event(s) removed).`,
        );
      } else {
        console.log(
          `Disabled fleet telemetry category '${category}'; purged ` +
            `${result.removedEntries} spool event(s).`,
        );
      }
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

export const telemetryCommand = new Command("telemetry")
  .description(DESCRIPTION)
  .addCommand(statusCommand)
  .addCommand(enableCommand)
  .addCommand(disableCommand)
  .addCommand(previewCommand)
  .addCommand(exportCommand)
  .addCommand(rotateIdCommand);
