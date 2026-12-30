import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import type { AppConfig } from "../config-service.js";
import { reloadConfigSnapshotStrict } from "../config-service.js";
import { createLogger } from "../logger.js";
import {
  INTENTIONAL_EMPTY_KEYS,
  PROCESS_ENV_AT_STARTUP,
  admitConfigTomlValues,
  loadConfigTomlValues,
  parseDotEnvText,
  readConfigFile,
} from "../config-toml.js";
import { applyPrismTomlLayer, loadPrismTomlLayer, prismProviderWarnings } from "./prism-toml.js";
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

const logger = createLogger("config-reload");

/** Record a SIGHUP request (signal handler; never touches config). */
export function requestConfigReload(): void {
  reloadRequested = true;
}

/** Take and clear the pending request (cycle boundary). */
function consumeConfigReloadRequest(): boolean {
  if (!reloadRequested) return false;
  reloadRequested = false;
  return true;
}

/**
 * Effective environment for a reload, rebuilt from the SAME layers/order the
 * startup loader used: raw process env snapshot (systemd/shell) > .env >
 * config.toml. Re-reading the files is what makes SIGHUP useful for edited
 * `.env`/config.toml; using the raw startup snapshot (not the merged live
 * `process.env`) keeps systemd precedence and lets a changed `.env` value win
 * over the boot-time injection.
 *
 * A malformed/unreadable `config.toml` or `.env` is a RESOLUTION FAILURE, not
 * an empty layer: returning empty values would let the reload fall back to code
 * defaults and silently reset every file-supplied override. The caller keeps
 * the last-known-good config instead.
 */
interface HotReloadEnvResolution {
  readonly env: typeof process.env;
  /** Non-null when a config file could not be resolved; the reload must keep last-known-good. */
  readonly error: string | null;
}

function resolveDotEnvLayer(env: typeof process.env): string | null {
  const read = readConfigFile(getPrismEnvPath());
  if (read.kind === "absent") return null;
  if (read.kind === "unreadable") {
    return `.env could not be resolved (${read.message})`;
  }
  for (const [key, value] of parseDotEnvText(read.text)) {
    // Ordinary empty env = unset (same rule as TOML/DB precedence and
    // provenance); INTENTIONAL_EMPTY_KEYS keep "" as the operator's value.
    if (env[key] === undefined || (env[key] === "" && !INTENTIONAL_EMPTY_KEYS.has(key))) {
      env[key] = value;
    }
  }
  return null;
}

// oxlint-disable-next-line complexity -- ordered layer precedence plus unreadable-.env probe.
export function resolveHotReloadEnv(
  baseEnv: typeof process.env = PROCESS_ENV_AT_STARTUP,
): HotReloadEnvResolution {
  const env: typeof process.env = { ...baseEnv };
  // Report an unreadable .env before a sibling prism.toml read failure so the
  // diagnostic still names the file the operator can act on.
  const dotEnvProbe = readConfigFile(getPrismEnvPath());
  if (dotEnvProbe.kind === "unreadable") {
    return { env, error: `.env could not be resolved (${dotEnvProbe.message})` };
  }
  const prismLayer = loadPrismTomlLayer(getPrismConfigDir(), {});
  if (prismLayer.parseError !== null) return { env, error: prismLayer.parseError };
  applyPrismTomlLayer(prismLayer.values, env);
  const dotEnvError = resolveDotEnvLayer(env);
  if (dotEnvError !== null) return { env, error: dotEnvError };
  if (prismLayer.provider !== null) {
    for (const warning of prismProviderWarnings(prismLayer.provider, env)) {
      logger.warn(`[config-reload] ${warning}`);
    }
  }
  const tomlLayer = loadConfigTomlValues(getPrismConfigDir());
  if (tomlLayer.parseError !== null) return { env, error: tomlLayer.parseError };
  // Startup admission rules: env-only and credential-bearing TOML values are
  // ignored at boot, so their presence must not register as a changed (and
  // restart-only) field that blocks an unrelated hot edit during a reload.
  const admitted = admitConfigTomlValues(tomlLayer.values);
  for (const warning of admitted.warnings) logger.warn(`[config-reload] ${warning}`);
  for (const [key, value] of admitted.values) {
    if (env[key] === undefined || (env[key] === "" && !INTENTIONAL_EMPTY_KEYS.has(key))) {
      env[key] = value;
    }
  }
  return { env, error: null };
}

type ConfigReloadPlan =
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

/** Read one field value from an AppConfig snapshot for diagnostics. */
export function configFieldSnapshotValue(
  config: AppConfig,
  field: string,
): ConfigSnapshotValue | undefined {
  return asSnapshot(config)[field];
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

function configValuesEqual(a: ConfigSnapshotValue, b: ConfigSnapshotValue): boolean {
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

function describeConfigReloadPlan(plan: ConfigReloadPlan): string {
  if (plan.kind === "noop") return "no changes";
  if (plan.kind === "apply") return `applied ${plan.changed.join(", ")}`;
  return `rejected — restart-only fields changed (${plan.restartOnly.join(", ")}); keeping last-known-good config`;
}

/**
 * Opt-in SIGHUP config reload, consumed at a scan-cycle boundary. The request
 * flag is set by the signal handler; this re-resolves the full config from the
 * current env/.env/config.toml/DB layers and swaps ONLY hot-reloadable fields.
 * Any restart-only change rejects the reload whole (last-known-good), and a
 * parse/validation defect is caught so the daemon always keeps running.
 */
export function reloadConfigAtCycleBoundary(
  config: AppConfig,
  env?: typeof process.env,
): Effect.Effect<boolean, never, never> {
  if (!consumeConfigReloadRequest()) return Effect.succeed(false);
  if (config.configHotReloadEnabled !== true) {
    logger.warn(
      "SIGHUP received but CONFIG_HOT_RELOAD_ENABLED is false — restart the engine to apply config changes",
    );
    return Effect.succeed(false);
  }
  const resolved = env === undefined ? resolveHotReloadEnv() : { env, error: null };
  if (resolved.error !== null) {
    logger.warn("[config-reload] failed — keeping last-known-good config", {
      error: resolved.error,
    });
    return Effect.succeed(false);
  }
  const reloadEnv = resolved.env;
  return reloadConfigSnapshotStrict(reloadEnv).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord(reloadEnv, { preserveEmptyStrings: true }),
    ),
    Effect.map((next) => {
      const plan = planConfigReload(config, next);
      if (plan.kind === "apply") {
        applyConfigReload(config, next);
        logger.info(`[config-reload] ${describeConfigReloadPlan(plan)}`);
        return true;
      }
      if (plan.kind === "reject") {
        logger.warn(`[config-reload] ${describeConfigReloadPlan(plan)}`);
      } else {
        logger.info("[config-reload] reload requested; no changes");
      }
      return false;
    }),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        logger.warn("[config-reload] failed — keeping last-known-good config", {
          error: String(cause),
        });
        return false;
      }),
    ),
  );
}
