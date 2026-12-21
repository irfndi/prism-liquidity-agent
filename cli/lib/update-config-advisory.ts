/**
 * Non-destructive post-update config advisory: reports config-version drift
 * and unknown config.toml keys after `prism update`. The update itself never
 * rewrites `.env`/`config.toml`; migration stays a human-run, acknowledged
 * CLI action.
 */
import { join } from "node:path";
import {
  configTomlPath,
  configYamlPath,
  findUnknownConfigTomlKeys,
  formatUnknownConfigTomlKeysWarning,
  loadConfigTomlValues,
} from "../../engine/config-toml.js";
import {
  inspectConfigVersion,
  type ConfigVersionState,
} from "../../engine/config/version-status.js";
import { getPrismConfigDir } from "../../engine/paths.js";
import { runMigrate } from "./config-migrate.js";

export interface UpdateConfigAdvisory {
  readonly state: ConfigVersionState;
  readonly detectedVersion: number;
  readonly expectedVersion: number;
  readonly migrationRequired: boolean;
  readonly breaking: boolean;
  readonly legacyYamlPresent: boolean;
  readonly unknownKeys: ReadonlyArray<string>;
  readonly plannedMoves: number;
  readonly plannedDrops: number;
  readonly plannedQuarantined: number;
  readonly commands: ReadonlyArray<string>;
  readonly message: string | null;
}

interface PlannedCounts {
  readonly moves: number;
  readonly drops: number;
  readonly quarantined: number;
}

const NO_PLAN: PlannedCounts = { moves: 0, drops: 0, quarantined: 0 };

function dryRunCounts(configDir: string): PlannedCounts {
  try {
    const report = runMigrate({
      dryRun: true,
      configDir,
      envPath: join(configDir, ".env"),
      tomlPath: configTomlPath(configDir),
      yamlPath: configYamlPath(configDir),
    });
    return {
      moves: report.plan.move.length,
      drops: report.plan.drop.length,
      quarantined: report.plan.quarantine.length,
    };
  } catch {
    return NO_PLAN;
  }
}

function hasPlannedChanges(planned: PlannedCounts): boolean {
  return planned.moves > 0 || planned.drops > 0 || planned.quarantined > 0;
}

function versionAdvisoryLines(
  status: ReturnType<typeof inspectConfigVersion>,
  planned: PlannedCounts,
  needsVersionPlan: boolean,
): string[] {
  if (status.warning === null) return [];
  const lines = [status.warning, ...status.commands.map((command) => `  ${command}`)];
  if (needsVersionPlan && hasPlannedChanges(planned)) {
    lines.push(
      `  Dry-run plan: ${planned.moves} move(s), ${planned.drops} drop(s), ` +
        `${planned.quarantined} quarantine(s) — review before applying.`,
    );
  }
  return lines;
}

function composeAdvisoryMessage(lines: ReadonlyArray<string>): string | null {
  if (lines.length === 0) return null;
  return [
    "Config files were preserved and not modified by this update.",
    ...lines,
    "No config is migrated automatically; run the commands above only after reviewing.",
  ].join("\n");
}

export function buildUpdateConfigAdvisory(
  configDir: string = getPrismConfigDir(),
): UpdateConfigAdvisory {
  const status = inspectConfigVersion(configDir);
  const unknown = findUnknownConfigTomlKeys(loadConfigTomlValues(configDir).values);
  const needsVersionPlan = status.state === "outdated" || status.state === "legacy-yaml";
  const planned = needsVersionPlan ? dryRunCounts(configDir) : NO_PLAN;
  const lines = versionAdvisoryLines(status, planned, needsVersionPlan);
  const unknownWarning = formatUnknownConfigTomlKeysWarning(unknown);
  if (unknownWarning !== null) lines.push(unknownWarning);
  const message = composeAdvisoryMessage(lines);

  return {
    state: status.state,
    detectedVersion: status.detectedVersion,
    expectedVersion: status.currentVersion,
    migrationRequired: status.migrationRequired,
    breaking: status.breaking,
    legacyYamlPresent: status.legacyYamlPresent,
    unknownKeys: unknown.map((entry) => entry.key),
    plannedMoves: planned.moves,
    plannedDrops: planned.drops,
    plannedQuarantined: planned.quarantined,
    commands: status.commands,
    message,
  };
}
