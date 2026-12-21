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

interface VersionSources {
  readonly envText: string | undefined;
  readonly tomlText: string | undefined;
  readonly yamlText: string | undefined;
}

interface ConfigVersionSourceTexts {
  envText?: string;
  tomlText?: string;
}

function detectVersionFromSources(sources: VersionSources): number {
  const versionSources: ConfigVersionSourceTexts = {};
  if (sources.envText !== undefined) versionSources.envText = sources.envText;
  if (sources.tomlText !== undefined) versionSources.tomlText = sources.tomlText;
  else if (sources.yamlText !== undefined) versionSources.tomlText = sources.yamlText;
  return detectConfigVersion(versionSources);
}

function classifyState(
  hasConfigFiles: boolean,
  legacyYamlPresent: boolean,
  detectedVersion: number,
): ConfigVersionState {
  if (!hasConfigFiles) return "uninitialized";
  if (legacyYamlPresent) return "legacy-yaml";
  if (detectedVersion > CURRENT_CONFIG_VERSION) return "newer";
  if (detectedVersion < CURRENT_CONFIG_VERSION) return "outdated";
  return "current";
}

function baseStatus(
  detectedVersion: number,
): Pick<
  ConfigVersionStatus,
  "detectedVersion" | "currentVersion" | "hasConfigFiles" | "legacyYamlPresent"
> {
  return {
    detectedVersion,
    currentVersion: CURRENT_CONFIG_VERSION,
    hasConfigFiles: true,
    legacyYamlPresent: false,
  };
}

function uninitializedStatus(detectedVersion: number): ConfigVersionStatus {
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

function legacyYamlStatus(detectedVersion: number): ConfigVersionStatus {
  return {
    ...baseStatus(detectedVersion),
    legacyYamlPresent: true,
    state: "legacy-yaml",
    migrationRequired: true,
    breaking: true,
    summary: `Legacy config.yaml detected (v${detectedVersion}; current v${CURRENT_CONFIG_VERSION})`,
    warning:
      `legacy config.yaml found without config.toml — its tuning is ignored by this Prism ` +
      `version (config v${detectedVersion} -> v${CURRENT_CONFIG_VERSION}). Files are not ` +
      `rewritten automatically.`,
    commands: ["prism config migrate --dry-run", "prism config migrate --acknowledge-breaking"],
  };
}

function newerStatus(detectedVersion: number): ConfigVersionStatus {
  return {
    ...baseStatus(detectedVersion),
    state: "newer",
    migrationRequired: false,
    breaking: false,
    summary: `Config version v${detectedVersion} is newer than this Prism (v${CURRENT_CONFIG_VERSION})`,
    warning:
      `config files are marked v${detectedVersion}, newer than this Prism supports ` +
      `(v${CURRENT_CONFIG_VERSION}); keys written by a newer version may be ignored — ` +
      `upgrade Prism before editing.`,
    commands: ["prism update"],
  };
}

function outdatedStatus(detectedVersion: number): ConfigVersionStatus {
  const breaking = isBreakingMigrationPath(detectedVersion);
  const commands = breaking
    ? ["prism config migrate --dry-run", "prism config migrate --acknowledge-breaking"]
    : ["prism config migrate --dry-run", "prism config migrate"];
  return {
    ...baseStatus(detectedVersion),
    state: "outdated",
    migrationRequired: true,
    breaking,
    summary: `Config version v${detectedVersion} is outdated (current v${CURRENT_CONFIG_VERSION})`,
    warning:
      `config files are not at the current config version (detected v${detectedVersion}, ` +
      `current v${CURRENT_CONFIG_VERSION}). Existing values still load, but keys from ` +
      `newer Prism versions may not apply; files are not rewritten automatically.`,
    commands,
  };
}

function currentStatus(detectedVersion: number): ConfigVersionStatus {
  return {
    ...baseStatus(detectedVersion),
    state: "current",
    migrationRequired: false,
    breaking: false,
    summary: `Config version v${detectedVersion} (current)`,
    warning: null,
    commands: [],
  };
}

function statusForState(state: ConfigVersionState, detectedVersion: number): ConfigVersionStatus {
  switch (state) {
    case "uninitialized":
      return uninitializedStatus(detectedVersion);
    case "legacy-yaml":
      return legacyYamlStatus(detectedVersion);
    case "newer":
      return newerStatus(detectedVersion);
    case "outdated":
      return outdatedStatus(detectedVersion);
    case "current":
      return currentStatus(detectedVersion);
  }
}

export function inspectConfigVersion(configDir: string = getPrismConfigDir()): ConfigVersionStatus {
  const sources: VersionSources = {
    envText: readText(join(configDir, ".env")),
    tomlText: readText(configTomlPath(configDir)),
    yamlText: readText(configYamlPath(configDir)),
  };
  const hasConfigFiles =
    sources.envText !== undefined ||
    sources.tomlText !== undefined ||
    sources.yamlText !== undefined;
  const legacyYamlPresent = sources.yamlText !== undefined && sources.tomlText === undefined;
  const detectedVersion = detectVersionFromSources(sources);
  const state = classifyState(hasConfigFiles, legacyYamlPresent, detectedVersion);
  return statusForState(state, detectedVersion);
}
