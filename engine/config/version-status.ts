/**
 * Config-file version status: compares the version marker in `.env` /
 * `config.toml` (or a legacy `config.yaml`) against the version this Prism
 * binary understands. Advisory only — loading never rewrites or blocks a
 * config file; migration stays a human-run CLI action.
 */
import { join } from "node:path";
import { configTomlPath, configYamlPath, readConfigFile } from "../config-toml.js";
import { getPrismConfigDir } from "../paths.js";
import {
  CONFIG_VERSION_MARKER,
  CURRENT_CONFIG_VERSION,
  detectConfigVersion,
  isBreakingMigrationPath,
} from "./parse.js";

export type ConfigVersionState = "current" | "outdated" | "newer" | "legacy-yaml" | "uninitialized";

export interface ConfigVersionStatus {
  /** Version marker found in the config files (0 = unmarked legacy). */
  readonly detectedVersion: number;
  /** Version this Prism binary writes and expects. */
  readonly currentVersion: number;
  readonly state: ConfigVersionState;
  readonly migrationRequired: boolean;
  readonly breaking: boolean;
  readonly legacyYamlPresent: boolean;
  readonly hasConfigFiles: boolean;
  readonly summary: string;
  /** Actionable warning when the config needs attention; null when healthy/fresh. */
  readonly warning: string | null;
  readonly commands: ReadonlyArray<string>;
}

/** Ensure a freshly written config/profile file carries the current version marker. */
export function stampConfigVersionMarker(
  text: string,
  version: number = CURRENT_CONFIG_VERSION,
): string {
  const markerLine = /^[ \t]*#\s*prism-config-version\s*[:=]\s*\d+[ \t]*$/gm;
  let replaced = false;
  const stamped = text.replace(markerLine, () => {
    replaced = true;
    return CONFIG_VERSION_MARKER(version);
  });
  if (replaced) return stamped;
  return `${CONFIG_VERSION_MARKER(version)}\n${text}`;
}

function readText(path: string): string | undefined {
  const read = readConfigFile(path);
  return read.kind === "text" ? read.text : undefined;
}

export function inspectConfigVersion(configDir: string = getPrismConfigDir()): ConfigVersionStatus {
  const envText = readText(join(configDir, ".env"));
  const tomlText = readText(configTomlPath(configDir));
  const yamlText = readText(configYamlPath(configDir));
  const hasConfigFiles = envText !== undefined || tomlText !== undefined || yamlText !== undefined;
  const legacyYamlPresent = yamlText !== undefined && tomlText === undefined;
  const detectedVersion = detectConfigVersion({
    ...(envText !== undefined ? { envText } : {}),
    ...(tomlText !== undefined
      ? { tomlText }
      : yamlText !== undefined
        ? { tomlText: yamlText }
        : {}),
  });

  if (!hasConfigFiles) {
    return {
      detectedVersion,
      currentVersion: CURRENT_CONFIG_VERSION,
      state: "uninitialized",
      migrationRequired: false,
      breaking: false,
      legacyYamlPresent: false,
      hasConfigFiles: false,
      summary: "No config files yet (fresh install)",
      warning: null,
      commands: [],
    };
  }

  if (legacyYamlPresent) {
    return {
      detectedVersion,
      currentVersion: CURRENT_CONFIG_VERSION,
      state: "legacy-yaml",
      migrationRequired: true,
      breaking: true,
      legacyYamlPresent: true,
      hasConfigFiles: true,
      summary: `Legacy config.yaml detected (v${detectedVersion}; current v${CURRENT_CONFIG_VERSION})`,
      warning:
        `legacy config.yaml found without config.toml — its tuning is ignored by this Prism ` +
        `version (config v${detectedVersion} -> v${CURRENT_CONFIG_VERSION}). Files are not ` +
        `rewritten automatically.`,
      commands: ["prism config migrate --dry-run", "prism config migrate --acknowledge-breaking"],
    };
  }

  if (detectedVersion > CURRENT_CONFIG_VERSION) {
    return {
      detectedVersion,
      currentVersion: CURRENT_CONFIG_VERSION,
      state: "newer",
      migrationRequired: false,
      breaking: false,
      legacyYamlPresent: false,
      hasConfigFiles: true,
      summary: `Config version v${detectedVersion} is newer than this Prism (v${CURRENT_CONFIG_VERSION})`,
      warning:
        `config files are marked v${detectedVersion}, newer than this Prism supports ` +
        `(v${CURRENT_CONFIG_VERSION}); keys written by a newer version may be ignored — ` +
        `upgrade Prism before editing.`,
      commands: ["prism update"],
    };
  }

  if (detectedVersion < CURRENT_CONFIG_VERSION) {
    const breaking = isBreakingMigrationPath(detectedVersion);
    const commands = breaking
      ? ["prism config migrate --dry-run", "prism config migrate --acknowledge-breaking"]
      : ["prism config migrate --dry-run", "prism config migrate"];
    return {
      detectedVersion,
      currentVersion: CURRENT_CONFIG_VERSION,
      state: "outdated",
      migrationRequired: true,
      breaking,
      legacyYamlPresent: false,
      hasConfigFiles: true,
      summary: `Config version v${detectedVersion} is outdated (current v${CURRENT_CONFIG_VERSION})`,
      warning:
        `config files are not at the current config version (detected v${detectedVersion}, ` +
        `current v${CURRENT_CONFIG_VERSION}). Existing values still load, but keys from ` +
        `newer Prism versions may not apply; files are not rewritten automatically.`,
      commands,
    };
  }

  return {
    detectedVersion,
    currentVersion: CURRENT_CONFIG_VERSION,
    state: "current",
    migrationRequired: false,
    breaking: false,
    legacyYamlPresent: false,
    hasConfigFiles: true,
    summary: `Config version v${detectedVersion} (current)`,
    warning: null,
    commands: [],
  };
}
