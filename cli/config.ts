import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Command } from "commander";
import { Effect, Layer } from "effect";
import {
  configYamlPath,
  isSecretConfigKey,
  loadConfigYamlValues,
  parseConfigYamlText,
  parseDotEnvText,
  PROCESS_ENV_AT_STARTUP,
  redactConfigValue,
  resolveConfigKeySource,
  type ConfigLayerMaps,
} from "../engine/config-yaml.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  ensurePrismConfigDir,
  getPrismConfigDir,
  getPrismDbPath,
  getPrismEnvPath,
} from "../engine/paths.js";
import {
  DB_CONFIG_KEYS,
  dbConfigKey,
  findDbConfigSpec,
  parseDbConfigValue,
} from "../engine/db-config.js";

/**
 * `prism config` — inspect and edit the DB-backed config sidecar.
 *
 * Precedence is env > DB > defaults. These commands read/write the SQLite
 * `metadata` table rows keyed `config.<ENV_KEY>`; a row only takes effect when
 * the corresponding env var is UNSET (env always wins). The engine honours
 * these rows at config load; this CLI is the editing surface.
 *
 * Only keys in the `DB_CONFIG_KEYS` allowlist are settable — secrets, wallet
 * keys, RPC URLs and paths are never stored here.
 */

function buildLayer(): Layer.Layer<DbService, never, never> {
  return DbLive(process.env.SQLITE_DB_PATH ?? getPrismDbPath());
}

function unknownKey(envKey: string): void {
  console.error(`Unknown config key: ${envKey}`);
  console.error(`Known keys: ${DB_CONFIG_KEYS.map((s) => s.envKey).join(", ")}`);
  process.exitCode = 1;
}

function loadFileLayerMaps() {
  const envPath = getPrismEnvPath();
  const dotEnv = existsSync(envPath)
    ? parseDotEnvText(readFileSync(envPath, "utf8"))
    : new Map<string, string>();
  const yamlLayer = loadConfigYamlValues(getPrismConfigDir());
  return { dotEnv, yaml: yamlLayer.values, yamlWarnings: [...yamlLayer.warnings] };
}

function buildLayerMaps() {
  return Effect.gen(function* () {
    const db = yield* DbService;
    const { dotEnv, yaml, yamlWarnings } = loadFileLayerMaps();
    const dbMap = new Map<string, string>();
    for (const spec of DB_CONFIG_KEYS) {
      const value = yield* db
        .getMetadata(dbConfigKey(spec.envKey))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (value !== null) dbMap.set(spec.envKey, value);
    }
    return { dotEnv, yaml, db: dbMap, yamlWarnings };
  });
}

function layerMapsOf(built: {
  dotEnv: ReadonlyMap<string, string>;
  yaml: ReadonlyMap<string, string>;
  db: ReadonlyMap<string, string>;
}): ConfigLayerMaps {
  return { rawEnv: PROCESS_ENV_AT_STARTUP, dotEnv: built.dotEnv, yaml: built.yaml, db: built.db };
}

function buildShowRows(
  built: {
    dotEnv: ReadonlyMap<string, string>;
    yaml: ReadonlyMap<string, string>;
    db: ReadonlyMap<string, string>;
  },
  onlyKey?: string,
) {
  const layers = layerMapsOf(built);
  if (onlyKey) {
    const resolved = resolveConfigKeySource(onlyKey, layers);
    return [
      {
        key: onlyKey,
        source: resolved.source,
        shadowed: resolved.shadowed,
        display: resolved.value === null ? null : redactConfigValue(onlyKey, resolved.value),
      },
    ];
  }
  const universe = new Set<string>([
    ...built.dotEnv.keys(),
    ...built.yaml.keys(),
    ...built.db.keys(),
  ]);
  for (const spec of DB_CONFIG_KEYS) {
    if (PROCESS_ENV_AT_STARTUP[spec.envKey] !== undefined) universe.add(spec.envKey);
  }
  return [...universe].sort().map((key) => {
    const resolved = resolveConfigKeySource(key, layers);
    return {
      key,
      source: resolved.source,
      shadowed: resolved.shadowed,
      display: resolved.value === null ? null : redactConfigValue(key, resolved.value),
    };
  });
}

const showCommand = new Command("show")
  .description("Show effective config across env/.env/config.yaml/DB layers (secrets redacted)")
  .option("--json", "JSON output")
  .option("--key <KEY>", "only this key")
  .action((opts: { json?: boolean; key?: string }) => {
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildLayerMaps();
        for (const w of built.yamlWarnings) console.error(`[config-yaml] ${w}`);
        const rows = buildShowRows(built, opts.key);
        if (opts.json) {
          console.log(
            JSON.stringify(
              Object.fromEntries(
                rows.map((r) => [
                  r.key,
                  { value: r.display, source: r.source, shadowed: r.shadowed },
                ]),
              ),
              null,
              2,
            ),
          );
          return;
        }
        if (rows.length === 0) {
          console.log("No config keys set in any layer (env/.env/config.yaml/DB all empty).");
          return;
        }
        for (const r of rows) {
          const shadow = r.shadowed.length > 0 ? ` [shadows: ${r.shadowed.join(", ")}]` : "";
          console.log(
            `${r.key} = ${r.display ?? "<default>"}  (from ${r.source ?? "default"})${shadow}`,
          );
        }
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to show config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

const profileCommand = new Command("profile")
  .description(
    "Install a YAML profile as <config-dir>/config.yaml (non-secret strategy config; secrets stay in .env)",
  )
  .argument("<path>", "path to a YAML profile file")
  .action((path: string) => {
    if (!existsSync(path)) {
      console.error(`Profile not found: ${path}`);
      process.exitCode = 1;
      return;
    }
    const text = readFileSync(path, "utf8");
    const parsed = parseConfigYamlText(text);
    for (const w of parsed.warnings) console.error(`[config-yaml] ${w}`);
    const secretKeys = [...parsed.values.keys()].filter(isSecretConfigKey);
    if (secretKeys.length > 0) {
      console.error(
        `Refusing profile with secret-looking keys (keep secrets in .env only): ${secretKeys.join(", ")}`,
      );
      process.exitCode = 1;
      return;
    }
    if (parsed.values.size === 0) {
      console.error("Profile contributed no config keys.");
      process.exitCode = 1;
      return;
    }
    ensurePrismConfigDir();
    const dest = configYamlPath(getPrismConfigDir());
    writeFileSync(dest, text, { mode: 0o600 });
    console.log(`Installed profile ${path} -> ${dest} (${parsed.values.size} keys).`);
    console.log("Restart the engine to apply (config loads at startup). Secrets stay in .env.");
  });

const listCommand = new Command("list")
  .description("List DB-backed config overrides and which env vars shadow them")
  .action(() => {
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildLayerMaps();
        for (const w of built.yamlWarnings) console.error(`[config-yaml] ${w}`);
        const layers = layerMapsOf(built);
        const rows = [...built.db.entries()].map(([key, value]) => ({ key, value }));
        if (rows.length === 0) {
          console.log("No DB-backed config overrides set.");
          console.log("Known keys (higher layers win when set):");
          for (const spec of DB_CONFIG_KEYS) {
            const resolved = resolveConfigKeySource(spec.envKey, layers);
            console.log(
              `  ${spec.envKey}${resolved.source !== null && resolved.source !== "db" ? `  (shadowed by ${resolved.source})` : ""}`,
            );
          }
          return;
        }
        console.log(
          "DB-backed config overrides (precedence: env > .env > config.yaml > DB > defaults):",
        );
        for (const { key, value } of rows) {
          const resolved = resolveConfigKeySource(key, layers);
          console.log(
            `  ${key} = ${value}${resolved.source !== null && resolved.source !== "db" ? `  (SHADOWED by ${resolved.source})` : ""}`,
          );
        }
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to list config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

const getCommand = new Command("get")
  .description(
    "Show the effective value for any config key across env/.env/config.yaml/DB layers (read-only; set stays allowlisted)",
  )
  .argument("<KEY>", "env-style key, e.g. MIN_POOL_TVL_USD")
  .action((key: string) => {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) {
      console.error(`Invalid config key (ENV-style expected): ${key}`);
      process.exitCode = 1;
      return;
    }
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildLayerMaps();
        for (const w of built.yamlWarnings) console.error(`[config-yaml] ${w}`);
        const resolved = resolveConfigKeySource(key, layerMapsOf(built));
        if (resolved.source === null) {
          console.log(`${key}=<default>  (not set)`);
        } else {
          console.log(
            `${key}=${redactConfigValue(key, resolved.value ?? "")}  (from ${resolved.source})`,
          );
        }
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to read config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

const setCommand = new Command("set")
  .description("Set a DB-backed config override (env still wins if the env var is set)")
  .argument("<KEY>", "env-style key, e.g. MIN_POOL_TVL_USD")
  .argument(
    "<VALUE>",
    "value to persist (boolean: true/false/1/0; number: numeric; enum: one of the allowed values)",
  )
  .action((key: string, value: string) => {
    const spec = findDbConfigSpec(key);
    if (!spec) {
      unknownKey(key);
      return;
    }
    // Validate + clamp BEFORE writing so a malformed value is never persisted.
    const parsed = parseDbConfigValue(spec, value);
    if (parsed === null) {
      const expected =
        spec.kind === "boolean"
          ? "a boolean (true/false/1/0)"
          : spec.kind === "enum"
            ? `one of: ${(spec.values ?? []).join(", ")}`
            : "a finite number";
      console.error(`Invalid value for ${key}: "${value}" (expected ${expected})`);
      process.exitCode = 1;
      return;
    }
    const stored = String(parsed);
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(dbConfigKey(key), stored);
        const shadowed = process.env[key] !== undefined;
        console.log(`Set ${key}=${stored} in DB.`);
        console.log("Note: the running engine loads config at startup — restart it to apply.");
        if (shadowed) {
          console.warn(
            `Note: env var ${key}=${process.env[key]} is set and will win over this DB value.`,
          );
        }
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to set config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

const unsetCommand = new Command("unset")
  .description("Remove a DB-backed config override (defaults / env take over)")
  .argument("<KEY>", "env-style key, e.g. MIN_POOL_TVL_USD")
  .action((key: string) => {
    const spec = findDbConfigSpec(key);
    if (!spec) {
      unknownKey(key);
      return;
    }
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.deleteMetadata(dbConfigKey(key));
        console.log(`Unset ${key}.`);
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to unset config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

export const configCommand = new Command("config")
  .description(
    "Inspect or edit config (precedence: env > .env > config.yaml > DB > defaults; secrets stay in .env)",
  )
  .addCommand(showCommand)
  .addCommand(profileCommand)
  .addCommand(listCommand)
  .addCommand(getCommand)
  .addCommand(setCommand)
  .addCommand(unsetCommand);
