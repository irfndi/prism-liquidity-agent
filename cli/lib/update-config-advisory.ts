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

export function buildUpdateConfigAdvisory(
  configDir: string = getPrismConfigDir(),
): UpdateConfigAdvisory {
  const status = inspectConfigVersion(configDir);
  const unknown = findUnknownConfigTomlKeys(loadConfigTomlValues(configDir).values);
  const unknownKeys = unknown.map((entry) => entry.key);
  const needsVersionPlan = status.state === "outdated" || status.state === "legacy-yaml";
  const planned = needsVersionPlan ? dryRunCounts(configDir) : NO_PLAN;

  const lines: string[] = [];
  if (status.warning !== null) {
    lines.push(status.warning);
    for (const command of status.commands) lines.push(`  ${command}`);
    if (needsVersionPlan && (planned.moves > 0 || planned.drops > 0 || planned.quarantined > 0)) {
      lines.push(
        `  Dry-run plan: ${planned.moves} move(s), ${planned.drops} drop(s), ` +
          `${planned.quarantined} quarantine(s) — review before applying.`,
      );
    }
  }
  const unknownWarning = formatUnknownConfigTomlKeysWarning(unknown);
  if (unknownWarning !== null) lines.push(unknownWarning);

  const message =
    lines.length === 0
      ? null
      : [
          "Config files were preserved and not modified by this update.",
          ...lines,
          "No config is migrated automatically; run the commands above only after reviewing.",
        ].join("\n");

  return {
    state: status.state,
    detectedVersion: status.detectedVersion,
    expectedVersion: status.currentVersion,
    migrationRequired: status.migrationRequired,
    breaking: status.breaking,
    legacyYamlPresent: status.legacyYamlPresent,
    unknownKeys,
    plannedMoves: planned.moves,
    plannedDrops: planned.drops,
    plannedQuarantined: planned.quarantined,
    commands: status.commands,
    message,
  };
}
