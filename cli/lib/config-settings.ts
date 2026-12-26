/** `prism config list|get|set|unset` command wiring. */
import { Command } from "commander";
import * as Effect from "effect/Effect";
import {
  PROCESS_ENV_AT_STARTUP,
  redactConfigValue,
  resolveConfigKeySource,
} from "../../engine/config-toml.js";
import { DbService } from "../../engine/services.js";
import {
  DB_CONFIG_KEYS,
  dbConfigKey,
  findDbConfigSpec,
  parseDbConfigValue,
  type DbConfigSpec,
} from "../../engine/db-config.js";
import { configDefaultFor, parseConfigBoolean } from "../../engine/config-service.js";
import { recordConfigHistory } from "../../engine/config-history.js";
import {
  buildLayer,
  buildLayerMaps,
  isKnownConfigKey,
  layerFileFor,
  layerMapsOf,
  loadFileLayerMaps,
  unknownKey,
} from "./config-layers.js";

export const listCommand = new Command("list")
  .description("List DB-backed config overrides and which env vars shadow them")
  .action(() => {
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildLayerMaps();
        for (const w of built.tomlWarnings) console.error(`[config-toml] ${w}`);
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
          "DB-backed config overrides (precedence: prism.toml > env > .env > config.toml > DB > defaults):",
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

export const getCommand = new Command("get")
  .description(
    "Show the effective value for any config key across env/.env/config.toml/DB layers (read-only; set stays allowlisted)",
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
        for (const w of built.tomlWarnings) console.error(`[config-toml] ${w}`);
        const resolved = resolveConfigKeySource(key, layerMapsOf(built));
        const dflt = configDefaultFor(key);
        if (resolved.source === null) {
          const knownNote = isKnownConfigKey(key) ? "" : "  (not read by engine)";
          console.log(`${key}=${dflt ?? "<default>"}  (from default)${knownNote}`);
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

/** Clamp report for `config set`: null when the parsed value equals the raw number. */
export function clampMessage(
  spec: {
    readonly envKey: string;
    readonly kind: DbConfigSpec["kind"];
    readonly min?: number | undefined;
    readonly max?: number | undefined;
  },
  raw: string,
  parsed: string | number | boolean | ReadonlyArray<string>,
): string | null {
  if (spec.kind !== "number") return null;
  if (Object.prototype.toString.call(parsed) !== "[object Number]") return null;
  // SAFETY: The Object.prototype.toString tag check above establishes parsed is a number here.
  const parsedNum = parsed as number;
  const rawNum = Number(raw.trim());
  if (!Number.isFinite(rawNum) || rawNum === parsedNum) return null;
  if (spec.max !== undefined && rawNum > spec.max)
    return `Clamped ${spec.envKey} from ${raw.trim()} to max ${spec.max}.`;
  if (spec.min !== undefined && rawNum < spec.min)
    return `Clamped ${spec.envKey} from ${raw.trim()} to min ${spec.min}.`;
  return `Clamped ${spec.envKey} from ${raw.trim()} to ${parsedNum}.`;
}

export const setCommand = new Command("set")
  .description("Set a DB-backed config override (env still wins if the env var is set)")
  .argument("<KEY>", "env-style key, e.g. MIN_POOL_TVL_USD")
  .argument(
    "<VALUE>",
    "value to persist (boolean: true/false/yes/no/on/off/1/0/y/n; number: numeric; enum: one of the allowed values; string: raw text; pubkey-list: comma-separated public keys)",
  )
  .action((key: string, value: string) => {
    const spec = findDbConfigSpec(key);
    if (!spec) {
      unknownKey(key);
      return;
    }
    const kind: string = spec.kind;
    // Validate + clamp BEFORE writing so a malformed value is never persisted.
    // Boolean specs also accept the unified spellings (yes/no/on/off/y/n).
    const parsed =
      kind === "boolean"
        ? (parseConfigBoolean(value.trim()) ?? parseDbConfigValue(spec, value))
        : parseDbConfigValue(spec, value);
    if (parsed === null) {
      const expected =
        spec.kind === "boolean"
          ? "a boolean (true/false/yes/no/on/off/1/0/y/n)"
          : spec.kind === "enum"
            ? `one of: ${(spec.values ?? []).join(", ")}`
            : spec.kind === "number"
              ? "a finite number"
              : `a valid ${kind} value`;
      console.error(`Invalid value for ${key}: "${value}" (expected ${expected})`);
      process.exitCode = 1;
      return;
    }
    const stored = Array.isArray(parsed) ? parsed.join(",") : String(parsed);
    const clamp = clampMessage(spec, value, parsed);
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(dbConfigKey(key), stored);
        yield* recordConfigHistory({ db, source: "config-set", label: key });
        console.log(`Set ${key}=${stored} in DB.`);
        if (clamp) console.log(clamp);
        console.log("Note: the running engine loads config at startup — restart it to apply.");
        const { dotEnv, toml, prismToml, preset } = loadFileLayerMaps();
        const resolved = resolveConfigKeySource(key, {
          rawEnv: PROCESS_ENV_AT_STARTUP,
          dotEnv,
          toml,
          db: new Map([[key, stored]]),
          prismToml,
          preset,
        });
        if (resolved.source !== null && resolved.source !== "db") {
          console.warn(
            `Shadowed by ${resolved.source} (${layerFileFor(resolved.source)}) — the DB value applies only when that layer is unset.`,
          );
        }
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to set config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

export const unsetCommand = new Command("unset")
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
        yield* recordConfigHistory({ db, source: "config-unset", label: key });
        console.log(`Unset ${key}.`);
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to unset config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });
