import { existsSync, readFileSync } from "node:fs";
import { installBigintWarningFilter } from "./bigint-warning-filter.js";
import { applyConfigTomlLayer, loadConfigTomlValues, parseDotEnvText } from "./config-toml.js";
import { ensurePrismConfigDir, getPrismConfigDir, getPrismEnvPath } from "./paths.js";

// Installed here — load-env is the first module every entry point imports
// (cli/index.ts, run-engine.ts), so the patch lands before any static import
// reaches bigint-buffer's module-load warn.
installBigintWarningFilter();

ensurePrismConfigDir();

/**
 * Load a `.env` file into `env` without overriding keys already set there —
 * the exact `dotenv` default this replaces (systemd/shell env wins over the
 * file). Missing or unreadable files are a silent no-op (dotenv `quiet`).
 *
 * The primary path is the runtime's built-in `process.loadEnvFile` (Bun
 * >= 1.4 and Node >= 21.7 both ship it), whose parser matches dotenv on
 * comments, blank lines, quoted/escaped/multiline values, inline comments,
 * `export` prefixes, and duplicate keys (last wins, no `${VAR}` expansion —
 * dotenv without dotenv-expand never expanded either). The `load` seam is
 * injectable for tests; pass `null` to force the fallback. The fallback
 * (runtimes without `loadEnvFile`) reuses the source-attribution parser:
 * simple KEY=VALUE, quotes stripped, no multiline/escape handling.
 */
export function loadEnvFileQuiet(
  path: string,
  env: Record<string, string | undefined> = process.env,
  load: ((filePath: string) => void) | null = "loadEnvFile" in process
    ? (filePath) => process.loadEnvFile(filePath)
    : null,
): void {
  if (!existsSync(path)) return;
  if (load !== null) {
    try {
      load(path);
    } catch {
      // Quiet parity: an unreadable file must never block startup.
    }
    return;
  }
  try {
    for (const [key, value] of parseDotEnvText(readFileSync(path, "utf8"))) {
      if (env[key] === undefined) env[key] = value;
    }
  } catch {
    // Quiet parity (see above).
  }
}

loadEnvFileQuiet(getPrismEnvPath());

// TOML profile layer (config.toml in the config dir): fills keys the env /
// .env layers left unset — precedence env > .env > config.toml > DB >
// defaults. The configDir-form apply emits the one-time legacy
// config.yaml nag (its values are ignored until migrated). Skipped in test
// mode (fixture determinism, mirrors db-config).
if (process.env.NODE_ENV !== "test" && process.env.VITEST !== "true") {
  const tomlLayer = loadConfigTomlValues(getPrismConfigDir());
  for (const warning of tomlLayer.warnings) console.warn(`[config-toml] ${warning}`);
  applyConfigTomlLayer(getPrismConfigDir());
}
