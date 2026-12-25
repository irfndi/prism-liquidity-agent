/** `prism config migrate --rollback` backup discovery and restore engine. */
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { configTomlPath, configYamlPath } from "../../engine/config-toml.js";
import { prismTomlPath } from "../../engine/config/prism-toml.js";
import { getPrismConfigDir, getPrismEnvPath } from "../../engine/paths.js";
import { detectConfigVersion } from "../../engine/config-service.js";
import { backupFile, MigrateRefusedError, writeFile0600 } from "./config-migrate.js";

// ── Rollback ────────────────────────────────────────────────────────────────

export interface ConfigBackupGroup {
  readonly timestamp: string;
  readonly envBackup?: string;
  readonly tomlBackup?: string;
  readonly yamlBackup?: string;
  readonly prismTomlBackup?: string;
}

export function listConfigBackups(
  opts: {
    readonly configDir?: string | undefined;
    readonly envPath?: string | undefined;
    readonly tomlPath?: string | undefined;
    readonly yamlPath?: string | undefined;
    readonly prismTomlPath?: string | undefined;
  } = {},
): ConfigBackupGroup[] {
  const configDir = opts.configDir ?? getPrismConfigDir();
  const envPath = opts.envPath ?? getPrismEnvPath();
  const tomlPath = opts.tomlPath ?? configTomlPath(configDir);
  const yamlPath = opts.yamlPath ?? configYamlPath(configDir);
  const prismPath = opts.prismTomlPath ?? prismTomlPath(configDir);
  const groups = new Map<
    string,
    {
      envBackup?: string;
      tomlBackup?: string;
      yamlBackup?: string;
      prismTomlBackup?: string;
    }
  >();
  const scan = (
    filePath: string,
    kind: "envBackup" | "tomlBackup" | "yamlBackup" | "prismTomlBackup",
  ): void => {
    const dir = dirname(filePath);
    if (!existsSync(dir)) return;
    const prefix = `${basename(filePath)}.bak.`;
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith(prefix)) continue;
      const ts = entry.slice(prefix.length);
      const group = groups.get(ts) ?? {};
      group[kind] = join(dir, entry);
      groups.set(ts, group);
    }
  };
  scan(envPath, "envBackup");
  scan(tomlPath, "tomlBackup");
  scan(yamlPath, "yamlBackup");
  scan(prismPath, "prismTomlBackup");
  return [...groups.entries()]
    .map(([timestamp, g]) => ({ timestamp, ...g }))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

export interface RollbackReport {
  readonly dryRun: boolean;
  readonly timestamp: string;
  readonly restored: ReadonlyArray<{ from: string; to: string }>;
  readonly safetyBackups: ReadonlyArray<string>;
  readonly version: number | undefined;
}

/**
 * Complete = env backup plus at most one tuning format (toml XOR yaml).
 * An env-only group is complete for a v2 box that had no config.toml/yaml;
 * `prism.toml` is optional (present only when the v3 step overwrote one).
 */
function isCompleteBackupGroup(group: ConfigBackupGroup): boolean {
  if (group.envBackup === undefined) return false;
  const hasToml = group.tomlBackup !== undefined;
  const hasYaml = group.yamlBackup !== undefined;
  return !(hasToml && hasYaml);
}

function chooseBackupGroup(
  groups: ReadonlyArray<ConfigBackupGroup>,
  timestamp: string | undefined,
): ConfigBackupGroup {
  if (timestamp !== undefined) {
    const found = groups.find((g) => g.timestamp === timestamp);
    if (found) return found;
    throw new MigrateRefusedError(
      `No backup set with timestamp "${timestamp}". Available: ${groups.map((g) => g.timestamp).join(", ")}`,
    );
  }
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i]!;
    if (isCompleteBackupGroup(group)) return group;
  }
  return groups[groups.length - 1]!;
}

function backupGroupVersion(chosen: ConfigBackupGroup): number | undefined {
  if (chosen.envBackup !== undefined) {
    return detectConfigVersion({ envText: readFileSync(chosen.envBackup, "utf8") });
  }
  const tuningBackup = chosen.tomlBackup ?? chosen.yamlBackup;
  if (tuningBackup !== undefined) {
    return detectConfigVersion({ tomlText: readFileSync(tuningBackup, "utf8") });
  }
  return undefined;
}

function backupGroupRestores(
  chosen: ConfigBackupGroup,
  envPath: string,
  tomlPath: string,
  yamlPath: string,
  prismPath: string,
): Array<{ from: string; to: string }> {
  const restored: Array<{ from: string; to: string }> = [];
  if (chosen.envBackup) restored.push({ from: chosen.envBackup, to: envPath });
  if (chosen.tomlBackup) restored.push({ from: chosen.tomlBackup, to: tomlPath });
  if (chosen.yamlBackup) restored.push({ from: chosen.yamlBackup, to: yamlPath });
  if (chosen.prismTomlBackup) restored.push({ from: chosen.prismTomlBackup, to: prismPath });
  return restored;
}

/**
 * Cross-format restore displacement: bringing back one tuning format
 * safety-backs-up and removes the other format's live file, so the
 * rolled-back box does not resurrect the format the backup predates.
 */
function displacedLiveFiles(
  chosen: ConfigBackupGroup,
  tomlPath: string,
  yamlPath: string,
  prismPath: string,
): string[] {
  const displaced: string[] = [];
  if (chosen.yamlBackup !== undefined && chosen.tomlBackup === undefined && existsSync(tomlPath)) {
    displaced.push(tomlPath);
  }
  if (chosen.tomlBackup !== undefined && chosen.yamlBackup === undefined && existsSync(yamlPath)) {
    displaced.push(yamlPath);
  }
  if (chosen.prismTomlBackup === undefined && existsSync(prismPath)) {
    displaced.push(prismPath);
  }
  return displaced;
}

function restoreBackupGroup(
  chosen: ConfigBackupGroup,
  envPath: string,
  tomlPath: string,
  yamlPath: string,
  prismPath: string,
  dryRun: boolean,
): RollbackReport {
  const restored = backupGroupRestores(chosen, envPath, tomlPath, yamlPath, prismPath);
  if (dryRun) {
    return {
      dryRun,
      timestamp: chosen.timestamp,
      restored,
      safetyBackups: [],
      version: backupGroupVersion(chosen),
    };
  }
  const displaced = displacedLiveFiles(chosen, tomlPath, yamlPath, prismPath);
  const safetyBackups: string[] = [];
  const ts = Date.now();
  for (const r of restored) {
    if (existsSync(r.to)) backupFile(r.to, ts, safetyBackups);
  }
  for (const live of displaced) backupFile(live, ts, safetyBackups);
  for (const r of restored) {
    writeFile0600(r.to, readFileSync(r.from, "utf8"));
  }
  for (const live of displaced) unlinkSync(live);
  return {
    dryRun,
    timestamp: chosen.timestamp,
    restored,
    safetyBackups,
    version: backupGroupVersion(chosen),
  };
}

export function runRollback(
  opts: {
    readonly timestamp?: string | undefined;
    readonly dryRun?: boolean | undefined;
    readonly configDir?: string | undefined;
    readonly envPath?: string | undefined;
    readonly tomlPath?: string | undefined;
    readonly yamlPath?: string | undefined;
    readonly prismTomlPath?: string | undefined;
  } = {},
): RollbackReport {
  const configDir = opts.configDir ?? getPrismConfigDir();
  const envPath = opts.envPath ?? getPrismEnvPath();
  const tomlPath = opts.tomlPath ?? configTomlPath(configDir);
  const yamlPath = opts.yamlPath ?? configYamlPath(configDir);
  const prismPath = opts.prismTomlPath ?? prismTomlPath(configDir);
  const groups = listConfigBackups({
    configDir,
    envPath,
    tomlPath,
    yamlPath,
    prismTomlPath: prismPath,
  });
  if (groups.length === 0) {
    throw new MigrateRefusedError(
      "No config backups found to roll back to (looked for <file>.bak.<timestamp> next to .env/config.toml/config.yaml/prism.toml). Nothing to restore.",
    );
  }
  const chosen = chooseBackupGroup(groups, opts.timestamp);
  return restoreBackupGroup(chosen, envPath, tomlPath, yamlPath, prismPath, opts.dryRun === true);
}
