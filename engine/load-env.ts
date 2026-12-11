import { config } from "dotenv";
import { installBigintWarningFilter } from "./bigint-warning-filter.js";
import { applyConfigYamlLayer, loadConfigYamlValues } from "./config-yaml.js";
import { ensurePrismConfigDir, getPrismConfigDir, getPrismEnvPath } from "./paths.js";

// Installed here — load-env is the first module every entry point imports
// (cli/index.ts, run-engine.ts), so the patch lands before any static import
// reaches bigint-buffer's module-load warn.
installBigintWarningFilter();

ensurePrismConfigDir();
config({ path: getPrismEnvPath(), quiet: true });

// YAML profile layer (config.yaml in the config dir): fills keys the env /
// .env layers left unset — precedence env > .env > config.yaml > DB >
// defaults. Skipped in test mode (fixture determinism, mirrors db-config).
if (process.env.NODE_ENV !== "test" && process.env.VITEST !== "true") {
  const yamlLayer = loadConfigYamlValues(getPrismConfigDir());
  for (const warning of yamlLayer.warnings) console.warn(`[config-yaml] ${warning}`);
  applyConfigYamlLayer(yamlLayer.values);
}
