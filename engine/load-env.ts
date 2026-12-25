import { installBigintWarningFilter } from "./bigint-warning-filter.js";
import {
  INTENTIONAL_EMPTY_KEYS,
  applyConfigTomlLayer,
  findRetiredConfigTomlKeys,
  findUnknownConfigTomlKeys,
  formatUnknownConfigTomlKeysWarning,
  loadConfigTomlValues,
  parseDotEnvText,
  readConfigFile,
} from "./config-toml.js";
import {
  applyPrismTomlLayer,
  loadPrismTomlLayer,
  prismProviderWarnings,
} from "./config/prism-toml.js";
import { inspectConfigVersion } from "./config/version-status.js";
import { ensurePrismConfigDir, getPrismConfigDir, getPrismEnvPath } from "./paths.js";
import { createLogger } from "./logger.js";
const log = createLogger("load-env");

// Installed here — load-env is the first module every entry point imports
// (cli/index.ts, run-engine.ts), so the patch lands before any static import
// reaches bigint-buffer's module-load warn.
installBigintWarningFilter();

ensurePrismConfigDir();

/**
 * Load a `.env` file into `env` — the exact `dotenv` default this replaces
 * (systemd/shell env wins over the file). Missing or unreadable files are a
 * silent no-op (dotenv `quiet`).
 *
 * An ORDINARY empty value is "unset", so the file fills it; `""` is a real
 * operator value only for INTENTIONAL_EMPTY_KEYS. This is the same rule the
 * TOML/DB layers and `prism config show` provenance apply — without it a
 * `KEY=""` shell/systemd pin would block `.env` while provenance still
 * reports `.env` as the effective source.
 *
 * Parsing uses the runtime's own `util.parseEnv` (through parseDotEnvText) —
 * the SAME parser `process.loadEnvFile` uses — so quoted values, inline
 * comments, `export` prefixes, escapes, multiline values and duplicate keys
 * resolve identically to the old loader.
 */
export function loadEnvFileQuiet(
  path: string,
  env: Record<string, string | undefined> = process.env,
): void {
  const read = readConfigFile(path);
  if (read.kind !== "text") return;
  for (const [key, value] of parseDotEnvText(read.text)) {
    if (env[key] === undefined || (env[key] === "" && !INTENTIONAL_EMPTY_KEYS.has(key))) {
      env[key] = value;
    }
  }
}

// Tier 0 operator file (prism.toml) injects BEFORE `.env` with overwrite so
// precedence becomes prism.toml > process env > .env > config.toml > DB.
// Skipped in test mode (fixture determinism, mirrors config.toml).
const isTestMode = process.env.NODE_ENV === "test" || process.env.VITEST === "true";
const prismLayer = isTestMode ? null : loadPrismTomlLayer(getPrismConfigDir(), {});
if (prismLayer !== null) {
  if (prismLayer.parseError !== null) {
    // One warning naming key/reason; apply none of the file.
    log.warn(`[prism-toml] ${prismLayer.parseError}`);
  } else {
    applyPrismTomlLayer(prismLayer.values, process.env);
  }
}

loadEnvFileQuiet(getPrismEnvPath());

// TOML profile layer (config.toml in the config dir): fills keys the env /
// .env layers left unset — precedence env > .env > config.toml > DB >
// defaults. The configDir-form apply emits the one-time legacy
// config.yaml nag (its values are ignored until migrated). Skipped in test
// mode (fixture determinism, mirrors db-config).
if (!isTestMode) {
  const configDir = getPrismConfigDir();
  if (prismLayer !== null && prismLayer.parseError === null) {
    for (const warning of prismProviderWarnings(prismLayer.provider ?? "keyless", process.env)) {
      log.warn(`[prism-toml] ${warning}`);
    }
  }
  const tomlLayer = loadConfigTomlValues(configDir);
  for (const warning of tomlLayer.warnings) log.warn(`[config-toml] ${warning}`);
  const unknownToml = formatUnknownConfigTomlKeysWarning(
    findUnknownConfigTomlKeys(tomlLayer.values),
  );
  if (unknownToml !== null) log.warn(`[config-toml] ${unknownToml}`);
  const retiredToml = findRetiredConfigTomlKeys(tomlLayer.values);
  if (retiredToml.length > 0) {
    log.info(`[config-toml] retired key(s) ignored: ${retiredToml.join(", ")} — safe to delete`);
  }
  applyConfigTomlLayer(configDir);
  const versionStatus = inspectConfigVersion(configDir);
  if (versionStatus.warning !== null) log.warn(`[config-version] ${versionStatus.warning}`);
}
