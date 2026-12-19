import fs from "node:fs";
import { ConfigProvider, Effect } from "effect";
import type { AppConfig } from "../config-service.js";
import { reloadConfigSnapshot } from "../config-service.js";
import { createLogger } from "../logger.js";
import {
  INTENTIONAL_EMPTY_KEYS,
  PROCESS_ENV_AT_STARTUP,
  loadConfigTomlValues,
  parseDotEnvText,
} from "../config-toml.js";
import { getPrismConfigDir, getPrismEnvPath } from "../paths.js";
import { HOT_RELOADABLE_CONFIG_FIELD_NAMES } from "./fields.js";

/**
 * Opt-in SIGHUP hot reload (CONFIG_HOT_RELOAD_ENABLED=false by default).
 *
 * The signal handler only records a request; the program consumes it at the
 * NEXT scan-cycle boundary so no in-flight decision sees a half-swapped config.
 * The whole reload is validated first: if any changed field is restart-only
 * (wallet key, RPC URL, DB path, channel, paper/live mode…), the reload is
 * REJECTED whole and the running config is kept — last-known-good. Parse or
 * validation defects are caught by the caller and also leave config untouched.
 */

let reloadRequested = false;

/** Record a SIGHUP request (signal handler; never touches config). */
export function requestConfigReload(): void {
  reloadRequested = true;
}

/** Take and clear the pending request (cycle boundary). */
export function consumeConfigReloadRequest(): boolean {
  if (!reloadRequested) return false;
  reloadRequested = false;
  return true;
}

export function clearConfigReloadRequest(): void {
  reloadRequested = false;
}

/**
 * Effective environment for a reload, rebuilt from the SAME layers/order the
 * startup loader used: raw process env snapshot (systemd/shell) > .env >
 * config.toml. Re-reading the files is what makes `SIGHUP` useful for edited
 * `.env`/config.toml; using the raw startup snapshot (not the merged live
 * `process.env`) keeps systemd precedence and lets a changed `.env` value win
 * over the boot-time injection.
 */
export function resolveHotReloadEnv(): typeof process.env {
  const env: typeof process.env = { ...PROCESS_ENV_AT_STARTUP };
  try {
    const envPath = getPrismEnvPath();
    if (fs.existsSync(envPath)) {
      for (const [key, value] of parseDotEnvText(fs.readFileSync(envPath, "utf8"))) {
        if (env[key] === undefined) env[key] = value;
      }
    }
  } catch {
    // Fail-open: an unreadable .env keeps the last-known-good config path
    // alive via the caller's parse-error handling.
  }
  for (const [key, value] of loadConfigTomlValues(getPrismConfigDir()).values) {
    if (env[key] === undefined || (env[key] === "" && !INTENTIONAL_EMPTY_KEYS.has(key))) {
      env[key] = value;
    }
  }
  return env;
}

export type ConfigReloadPlan =
  | { readonly kind: "noop" }
  | { readonly kind: "apply"; readonly changed: ReadonlyArray<string> }
  | {
      readonly kind: "reject";
      readonly changed: ReadonlyArray<string>;
      readonly restartOnly: ReadonlyArray<string>;
    };

/**
 * The value shapes an AppConfig field can hold: scalars, primitive arrays
 * (mints, TP rungs), read-only sets (stablecoin/RWA allowlists), and small
 * plain records (SignalWeights). No functions, dates or class instances.
 */
type ConfigSnapshotScalar = string | number | boolean | null | undefined;
export type ConfigSnapshotValue =
  | ConfigSnapshotScalar
  | ReadonlyArray<ConfigSnapshotValue>
  | ReadonlySet<ConfigSnapshotValue>
  | { readonly [key: string]: ConfigSnapshotValue };

type AppConfigSnapshot = Readonly<Record<string, ConfigSnapshotValue>>;
type ConfigSnapshotRecord = { readonly [key: string]: ConfigSnapshotValue };

function asSnapshot(config: AppConfig): AppConfigSnapshot {
  // SAFETY: AppConfig is a flat record of the value shapes above (scalars,
  // primitive arrays, ReadonlySet allowlists, small plain records); the diff
  // only reads own enumerable fields and never mutates either object. The
  // double assertion is required because AppConfig declares named fields and
  // no string index signature.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions
  return config as unknown as AppConfigSnapshot;
}

function arraysEqual(
  a: ReadonlyArray<ConfigSnapshotValue>,
  b: ReadonlyArray<ConfigSnapshotValue>,
): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => configValuesEqual(value, b[index]));
}

function setsEqual(
  a: ReadonlySet<ConfigSnapshotValue>,
  b: ReadonlySet<ConfigSnapshotValue>,
): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function recordsEqual(a: ConfigSnapshotRecord, b: ConfigSnapshotRecord): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(b, key) && configValuesEqual(a[key], b[key]),
  );
}

function isSnapshotRecord(value: ConfigSnapshotValue): value is ConfigSnapshotRecord {
  return Object.prototype.toString.call(value) === "[object Object]";
}

export function configValuesEqual(a: ConfigSnapshotValue, b: ConfigSnapshotValue): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return arraysEqual(a, b);
  if (a instanceof Set && b instanceof Set) {
    // SAFETY: Set membership below is read-only and the snapshot contract
    // restricts sets to string allowlists.
    return setsEqual(a as ReadonlySet<ConfigSnapshotValue>, b as ReadonlySet<ConfigSnapshotValue>);
  }
  if (isSnapshotRecord(a) && isSnapshotRecord(b)) return recordsEqual(a, b);
  return false;
}

/** Pure diff: which AppConfig fields changed and whether any is restart-only. */
export function planConfigReload(current: AppConfig, next: AppConfig): ConfigReloadPlan {
  const currentFields = asSnapshot(current);
  const nextFields = asSnapshot(next);
  const fields = new Set<string>([...Object.keys(currentFields), ...Object.keys(nextFields)]);
  const changed: string[] = [];
  for (const field of fields) {
    if (!configValuesEqual(currentFields[field], nextFields[field])) changed.push(field);
  }
  if (changed.length === 0) return { kind: "noop" };
  const restartOnly = changed.filter((field) => !HOT_RELOADABLE_CONFIG_FIELD_NAMES.has(field));
  if (restartOnly.length > 0) {
    return { kind: "reject", changed: changed.sort(), restartOnly: restartOnly.sort() };
  }
  return { kind: "apply", changed: changed.sort() };
}

/**
 * Atomic swap of the validated fields. Object.assign runs synchronously, so no
 * cycle code can observe a partially updated config between two field reads.
 */
export function applyConfigReload(current: AppConfig, next: AppConfig): void {
  Object.assign(current, next);
}

export function describeConfigReloadPlan(plan: ConfigReloadPlan): string {
  if (plan.kind === "noop") return "no changes";
  if (plan.kind === "apply") return `applied ${plan.changed.join(", ")}`;
  return `rejected — restart-only fields changed (${plan.restartOnly.join(", ")}); keeping last-known-good config`;
}

const logger = createLogger("config-reload");

/**
 * Opt-in SIGHUP config reload, consumed at a scan-cycle boundary. The request
 * flag is set by the signal handler; this re-resolves the full config from the
 * current env/.env/config.toml/DB layers and swaps ONLY hot-reloadable fields.
 * Any restart-only change rejects the reload whole (last-known-good), and a
 * parse/validation defect is caught so the daemon always keeps running.
 */
export function reloadConfigAtCycleBoundary(
  config: AppConfig,
  env: typeof process.env = resolveHotReloadEnv(),
): Effect.Effect<void, never, never> {
  if (!consumeConfigReloadRequest()) return Effect.void;
  if (config.configHotReloadEnabled !== true) {
    logger.warn(
      "SIGHUP received but CONFIG_HOT_RELOAD_ENABLED is false — restart the engine to apply config changes",
    );
    return Effect.void;
  }
  return reloadConfigSnapshot.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
    ),
    Effect.map((next) => {
      const plan = planConfigReload(config, next);
      if (plan.kind === "apply") {
        applyConfigReload(config, next);
        logger.info(`[config-reload] ${describeConfigReloadPlan(plan)}`);
      } else if (plan.kind === "reject") {
        logger.warn(`[config-reload] ${describeConfigReloadPlan(plan)}`);
      } else {
        logger.info("[config-reload] reload requested; no changes");
      }
      return undefined;
    }),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        logger.warn("[config-reload] failed — keeping last-known-good config", {
          error: String(cause),
        });
      }),
    ),
    Effect.asVoid,
  );
}
