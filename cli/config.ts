import { Command } from "commander";
import {
  clearPersistedThresholdMetadata,
  readPersistedThresholdMetadata,
  type PersistedThresholdMetadata,
} from "../engine/db/signals.js";
import { showCommand } from "./lib/config-show.js";
import { profileCommand } from "./lib/config-profile.js";
import { getCommand, listCommand, setCommand, unsetCommand } from "./lib/config-settings.js";
import {
  formatMigrateReport,
  MigrateRefusedError,
  runMigrateVerified,
} from "./lib/config-migrate.js";
import { runRollback } from "./lib/config-rollback.js";
import { configHistoryCommand, recordConfigHistoryViaCli } from "./lib/config-history.js";
import { resolveCliDbPath } from "./runtime.js";

export {
  isKnownConfigKey,
  nearestKnownKey,
  layerFileFor,
  entryCapShowWarning,
  fallenAngelShowWarning,
  type ShowRow,
  type ShowProvenance,
} from "./lib/config-layers.js";
export {
  YAML_PROFILE_REFUSAL,
  PAPER_ONLY_PROFILE_KEYS,
  resolveProfilePath,
  listBundledProfiles,
  isDraftProfile,
  validateProfileValues,
  diffProfileValues,
  runProfileInstall,
  type ProfileInstallOptions,
  type ProfileInstallResult,
} from "./lib/config-profile.js";
export { clampMessage } from "./lib/config-settings.js";
export {
  buildMigratePlan,
  serializeMigratedEnv,
  serializeMigratedToml,
  MigrateRefusedError,
  runMigrate,
  formatMigrateReport,
  type MigrateInventoryEntry,
  type MigrateMove,
  type MigratePlan,
  type MigrateBuild,
  type MigrateOptions,
  type MigrateReport,
} from "./lib/config-migrate.js";
export {
  listConfigBackups,
  runRollback,
  type ConfigBackupGroup,
  type RollbackReport,
} from "./lib/config-rollback.js";
export {
  configHistoryCommand,
  formatConfigHistory,
  readConfigHistoryViaCli,
  recordConfigHistoryViaCli,
} from "./lib/config-history.js";

/**
 * `prism config` — inspect and edit layered config.
 *
 * Precedence is env > .env > config.toml > DB > defaults. `.env` holds
 * secrets/RPC only; non-secret tuning lives in config.toml; DB-settable
 * toggles can also be written with `prism config set`.
 *
 * Only keys in the `DB_CONFIG_KEYS` allowlist are DB-settable — secrets,
 * wallet keys, RPC URLs and paths are never stored there.
 */

interface MigrateActionOpts {
  dryRun?: boolean;
  from?: string;
  json?: boolean;
  force?: boolean;
  acknowledgeBreaking?: boolean;
  rollback?: boolean | string;
  verifyEquivalent?: boolean;
}

function printRollbackReport(report: Awaited<ReturnType<typeof runRollback>>, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.dryRun) {
    console.log(
      `Dry-run rollback: would restore backup set ${report.timestamp}:\n${report.restored.map((r) => `  ${r.from} -> ${r.to}`).join("\n")}`,
    );
  } else {
    console.log(
      `Rolled back to backup set ${report.timestamp} (config version ${report.version ?? "unknown"}). Safety backups: ${report.safetyBackups.join(", ") || "(none)"}`,
    );
    for (const r of report.restored) console.log(`  ${r.from} -> ${r.to}`);
  }
}

async function handleMigrateAction(opts: MigrateActionOpts): Promise<void> {
  try {
    if (opts.rollback !== undefined) {
      const report = runRollback({
        timestamp: opts.rollback === true || opts.rollback === false ? undefined : opts.rollback,
        dryRun: opts.dryRun === true,
      });
      printRollbackReport(report, opts.json === true);
      if (opts.dryRun !== true) {
        await recordConfigHistoryViaCli({ source: "config-migrate", label: "rollback" });
      }
      return;
    }
    const report = await runMigrateVerified({
      from: opts.from,
      dryRun: opts.dryRun === true,
      force: opts.force === true,
      acknowledgeBreaking: opts.acknowledgeBreaking === true,
      verifyEquivalent: opts.verifyEquivalent === true,
    });
    console.log(formatMigrateReport(report, { json: opts.json === true }));
    if (report.alreadyMigrated) console.log("Already migrated.");
    if (report.applied) {
      await recordConfigHistoryViaCli({
        source: "config-migrate",
        label: `config v${report.plan.fromVersion} -> v${report.plan.toVersion}`,
      });
    }
  } catch (err) {
    if (err instanceof MigrateRefusedError) {
      console.error(err.message);
      process.exitCode = 2;
      return;
    }
    console.error(`Migration failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

const migrateCommand = new Command("migrate")
  .description(
    "Migrate legacy config layouts (v2→v3 moves Tier 0 keys to prism.toml; below v2 needs --acknowledge-breaking)",
  )
  .option(
    "--dry-run",
    "Print the plan only — write nothing (always allowed, even for breaking paths)",
  )
  .option(
    "--from <path>",
    "Inventory this .env/.toml/.yaml file instead of the active config files",
  )
  .option("--json", "Machine-readable plan JSON (secret values never included)")
  .option("--force", "Apply despite plan warnings")
  .option(
    "--acknowledge-breaking",
    "Human acknowledgement for a breaking migration path (flag-only; agents must not pass silently)",
  )
  .option(
    "--verify-equivalent",
    "Load the effective AppConfig before and after the simulated v3 layout; refuse on any key delta (dry-run always prints the diff summary)",
  )
  .option(
    "--rollback [<timestamp>]",
    "Restore timestamped config backups (latest complete pair by default)",
  )
  .addHelpText(
    "after",
    `
Old -> new:
  Tier 0 operator keys (config.toml/.env) -> prism.toml (friendly names; conflicts resolved in favour of .env)
  active strategy pins in .env      -> engine defaults (commented block) or config.toml tuning
  secrets mixed with tuning in .env -> secrets/RPC stay .env (0600), tuning -> config.toml
  legacy config.yaml (v1)           -> backed up, converted to config.toml, then unlinked
  unknown/typo keys                 -> quarantined (listed, never carried over)
  prism-<name> profiles             -> explicit PRISM_DATA_DIR/SQLITE_DB_PATH pairing lines in .env
Agents: always --dry-run first and read the plan JSON.
Exit codes: 0 ok/no-op · 2 refused (needs --acknowledge-breaking, broken chain, or no backup) · 1 other errors.
Breaking paths require a human to run: prism config migrate --acknowledge-breaking`,
  )
  .action((opts: MigrateActionOpts) => handleMigrateAction(opts));

interface ThresholdResetReport {
  readonly ok: true;
  readonly command: "reset-thresholds";
  readonly dryRun: boolean;
  readonly dbPath: string;
  /** Persisted threshold-evolution metadata found (dry-run) or deleted (apply). */
  readonly keys: ReadonlyArray<PersistedThresholdMetadata>;
  readonly cleared: number;
  readonly restartRequired: boolean;
}

function formatThresholdResetText(report: ThresholdResetReport): string {
  const count = report.keys.length;
  const noun = `${count} persisted threshold-evolution metadata key${count === 1 ? "" : "s"}`;
  const lines: string[] = [];
  if (report.dryRun) {
    if (count === 0) {
      lines.push(
        `Dry-run: no persisted evolved thresholds found in ${report.dbPath}. Nothing would be cleared.`,
      );
      return lines.join("\n");
    }
    lines.push(`Dry-run: would clear ${noun} from ${report.dbPath} (nothing deleted):`);
    for (const entry of report.keys) lines.push(`  ${entry.key} = ${entry.value}`);
    lines.push(
      "Re-run without --dry-run to clear them; restarting prism-agent will then re-seed thresholds from current config.toml/env defaults (MIN_FEE_IL_RATIO, VOLUME_AUTH_THRESHOLD, MIN_BIN_UTILIZATION).",
    );
    return lines.join("\n");
  }
  if (count === 0) {
    lines.push(`No persisted evolved thresholds found in ${report.dbPath}. Nothing cleared.`);
    return lines.join("\n");
  }
  lines.push(`Cleared ${noun} from ${report.dbPath}:`);
  for (const entry of report.keys) lines.push(`  ${entry.key} (was ${entry.value})`);
  lines.push(
    "Restart prism-agent to re-seed thresholds from current config.toml/env defaults (MIN_FEE_IL_RATIO, VOLUME_AUTH_THRESHOLD, MIN_BIN_UTILIZATION). A running engine keeps its in-memory evolved thresholds until restarted.",
  );
  return lines.join("\n");
}

const resetThresholdsCommand = new Command("reset-thresholds")
  .description(
    "Clear persisted evolved thresholds (global + per-lane) and the evolution counter so a restart re-seeds from config.toml/env",
  )
  .option("--dry-run", "Show persisted evolved-threshold metadata without deleting it")
  .option("--json", "Machine-readable report")
  .action((opts: { readonly dryRun?: boolean; readonly json?: boolean }) => {
    const dbPath = resolveCliDbPath();
    const dryRun = opts.dryRun === true;
    let report: ThresholdResetReport;
    try {
      const keys = dryRun
        ? readPersistedThresholdMetadata(dbPath)
        : clearPersistedThresholdMetadata(dbPath);
      report = {
        ok: true,
        command: "reset-thresholds",
        dryRun,
        dbPath,
        keys,
        cleared: dryRun ? 0 : keys.length,
        restartRequired: !dryRun && keys.length > 0,
      };
    } catch (err) {
      console.error(
        `Failed to reset persisted thresholds: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      opts.json === true ? JSON.stringify(report, null, 2) : formatThresholdResetText(report),
    );
  });

export const configCommand = new Command("config")
  .description(
    "Inspect or edit config (precedence: prism.toml > env > .env > config.toml > DB > defaults; secrets stay in .env)",
  )
  .addHelpText(
    "after",
    `
Opt-in lanes FALLEN_ANGEL / HOT_WINDOW / LAUNCH / RUNNER are profile-selected
only — enable via a profile or MARKET_SCAN_*/LAUNCH_* flags, never by default.`,
  )
  .addCommand(showCommand)
  .addCommand(profileCommand)
  .addCommand(listCommand)
  .addCommand(getCommand)
  .addCommand(setCommand)
  .addCommand(unsetCommand)
  .addCommand(migrateCommand)
  .addCommand(configHistoryCommand)
  .addCommand(resetThresholdsCommand);
