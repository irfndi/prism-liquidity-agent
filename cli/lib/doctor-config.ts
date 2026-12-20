/** Doctor config-key and entry-cap checks. */
import { existsSync, readFileSync } from "node:fs";
import { getPrismConfigDir, getPrismEnvPath } from "../../engine/paths.js";
import {
  diagnoseEntryCapConflicts,
  formatEntryCapConflict,
} from "../../engine/config-conflicts.js";
import { ENTRY_SIZE_FLOOR_USD } from "../../engine/entry-sizing.js";
import { shouldDiscoverPools } from "../../engine/pool-policy.js";
import {
  KNOWN_CONFIG_KEYS,
  configWarnings,
  parseConfigBoolean,
  type ConfigWarning,
} from "../../engine/config-service.js";
import { DB_CONFIG_KEYS } from "../../engine/db-config.js";
import { loadConfigTomlValues, parseDotEnvText } from "../../engine/config-toml.js";
import { nearestKnownKey } from "../config.js";
import { check, type DoctorCheck } from "./doctor-core.js";

export function resolveMarketScanFlag(
  envRaw: string | undefined,
  marketScanEnabled: boolean | undefined,
): boolean {
  if (envRaw !== undefined) {
    const parsed = parseConfigBoolean(envRaw);
    if (parsed !== undefined) return parsed;
  }
  return marketScanEnabled === true;
}

export const FALLEN_ANGEL_PREREQ_MESSAGE =
  "FALLEN_ANGEL_ENABLED has no effect until ENABLE_POOL_DISCOVERY=true (paper) or AUTONOMOUS_TOKEN_MODE!=off";

/**
 * FALLEN_ANGEL is an opt-in lane whose candidate feed is pool discovery:
 * enabling the lane without discovery/autonomous mode silently does nothing.
 * Pure display — doctor never auto-enables discovery.
 */
export function fallenAngelPrereqCheck(
  config: Parameters<typeof shouldDiscoverPools>[0] & { readonly fallenAngelEnabled?: boolean },
): DoctorCheck {
  if (config.fallenAngelEnabled !== true) {
    return check("fallen-angel-prereq", "pass", "Fallen-angel lane off (opt-in lane)");
  }
  if (shouldDiscoverPools(config)) {
    return check(
      "fallen-angel-prereq",
      "pass",
      "Fallen-angel lane on with its discovery prerequisite satisfied",
    );
  }
  return check("fallen-angel-prereq", "warn", FALLEN_ANGEL_PREREQ_MESSAGE);
}

/** Config parse warnings collected by the engine loader (visible in --json too). */
export function checkConfigWarnings(
  warnings: ReadonlyArray<ConfigWarning> = configWarnings,
): DoctorCheck {
  if (warnings.length === 0) {
    return check("config-warnings", "pass", "No config parse warnings");
  }
  const detail = warnings
    .map((w) => `${w.name}="${w.raw}" (applied ${String(w.applied)})`)
    .join("; ");
  return check(
    "config-warnings",
    "warn",
    `${warnings.length} config value(s) fell back to defaults: ${detail}`,
  );
}

export interface EntryCapDoctorConfig {
  readonly paperTrading: boolean;
  readonly paperPortfolioUsd: number;
  readonly entrySizeFloorUsd?: number | undefined;
  readonly minEntrySizeUsd?: number | undefined;
  readonly minEntrySizePct?: number | undefined;
  readonly maxOpenPositions?: number | undefined;
  readonly maxEntrySizeUsd: number;
  readonly maxEntrySizePct?: number | undefined;
  readonly maxPerPoolAllocationPct: number;
  readonly hotWindowEnabled?: boolean | undefined;
  readonly hotWindowEntrySizeUsd?: number | undefined;
  readonly hotWindowMinSharePct?: number | undefined;
  readonly hotWindowMaxSharePct?: number | undefined;
  readonly hotWindowMinPoolTvlUsd?: number | undefined;
  readonly hotWindowMaxPoolTvlUsd?: number | undefined;
  readonly launchScanEnabled?: boolean | undefined;
  readonly launchExecutionEnabled?: boolean | undefined;
  readonly launchPositionMaxSizeUsd?: number | undefined;
  readonly marketScanAllowMintAuthorityRunner?: boolean | undefined;
  readonly marketScanMintAuthorityRunnerMaxSizeUsd?: number | undefined;
}

function entryCapPassCheck(
  config: EntryCapDoctorConfig,
  minTicket: number,
  equityUsd: number | undefined,
): DoctorCheck {
  const pct = config.maxPerPoolAllocationPct;
  if (pct <= 0) {
    return check(
      "entry-cap",
      "pass",
      `MIN_ENTRY_SIZE_USD $${minTicket}: MAX_PER_POOL_ALLOCATION_PCT is 0 — allocation blocks every ENTER`,
    );
  }
  const requiredEquity = minTicket / pct;
  if (equityUsd !== undefined) {
    const effectiveCap = Math.min(config.maxEntrySizeUsd, equityUsd * pct);
    return check(
      "entry-cap",
      "pass",
      `MIN_ENTRY_SIZE_USD $${minTicket}: effective cap $${effectiveCap.toFixed(2)} at configured paper equity $${equityUsd.toFixed(2)} (needs equity >= $${requiredEquity.toFixed(2)})`,
    );
  }
  return check(
    "entry-cap",
    "pass",
    `MIN_ENTRY_SIZE_USD $${minTicket}: needs live equity >= $${requiredEquity.toFixed(2)} at ${(pct * 100).toFixed(0)}% allocation; run 'prism status' to check current equity`,
  );
}

/**
 * Entry-sizing config conflict check (diagnostic only; never changes limits).
 * Paper mode evaluates against PAPER_PORTFOLIO_USD. Live equity is not read by
 * the offline doctor — `prism status` and startup/cycle warnings cover the
 * live equity × allocation interaction.
 */
export function checkEntryCapConfig(config: EntryCapDoctorConfig): DoctorCheck {
  const minTicket = config.minEntrySizeUsd ?? 0;
  const entrySizeFloorUsd = config.entrySizeFloorUsd ?? ENTRY_SIZE_FLOOR_USD;
  const minTicketPct = config.minEntrySizePct ?? 0;
  const effectiveMinTicket = Math.max(minTicket, entrySizeFloorUsd);
  const equityUsd = config.paperTrading ? config.paperPortfolioUsd : undefined;
  const conflicts = diagnoseEntryCapConflicts({
    entrySizeFloorUsd,
    minEntrySizeUsd: minTicket,
    minEntrySizePct: minTicketPct,
    maxOpenPositions: config.maxOpenPositions,
    maxEntrySizeUsd: config.maxEntrySizeUsd,
    maxEntrySizePct: config.maxEntrySizePct,
    maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
    equityUsd,
    hotWindowEnabled: config.hotWindowEnabled,
    hotWindowEntrySizeUsd: config.hotWindowEntrySizeUsd,
    hotWindowMinSharePct: config.hotWindowMinSharePct,
    hotWindowMaxSharePct: config.hotWindowMaxSharePct,
    hotWindowMinPoolTvlUsd: config.hotWindowMinPoolTvlUsd,
    hotWindowMaxPoolTvlUsd: config.hotWindowMaxPoolTvlUsd,
    launchScanEnabled: config.launchScanEnabled,
    launchExecutionEnabled: config.launchExecutionEnabled,
    launchPositionMaxSizeUsd: config.launchPositionMaxSizeUsd,
    mintAuthorityRunnerEnabled: config.marketScanAllowMintAuthorityRunner,
    mintAuthorityRunnerMaxSizeUsd: config.marketScanMintAuthorityRunnerMaxSizeUsd,
  });
  if (conflicts.length > 0) {
    return check("entry-cap", "warn", conflicts.map(formatEntryCapConflict).join(" | "));
  }
  if (effectiveMinTicket <= 0 && minTicketPct <= 0) {
    return check("entry-cap", "pass", "MIN_ENTRY_SIZE_USD / MIN_ENTRY_SIZE_PCT disabled (0)");
  }
  return entryCapPassCheck(config, effectiveMinTicket, equityUsd);
}

export interface UnknownKeysByLayer {
  readonly layer: string;
  readonly keys: ReadonlyArray<string>;
}

/** Layer keys the engine never reads (not in the known registry or DB allowlist). */
export function findUnknownConfigKeys(
  layers: Readonly<Record<string, Iterable<string>>>,
  known: ReadonlySet<string>,
): UnknownKeysByLayer[] {
  const out: UnknownKeysByLayer[] = [];
  for (const [layer, keys] of Object.entries(layers)) {
    const unknown = [...keys].filter((k) => !known.has(k)).sort();
    if (unknown.length > 0) out.push({ layer, keys: unknown });
  }
  return out;
}

/** Known process-env PRISM_* keys that are runtime/path knobs, not config. */
const KNOWN_PROCESS_ENV_PRISM_KEYS: ReadonlySet<string> = new Set([
  "PRISM_AGENT_ID",
  "PRISM_ALLOW_DIRECT",
  "PRISM_API_URL",
  "PRISM_BIN",
  "PRISM_BIN_DIR",
  "PRISM_CALLER_CWD",
  "PRISM_CHANNEL",
  "PRISM_CONFIG_DIR",
  "PRISM_CREDENTIALS_FILE",
  "PRISM_DAMM_RECORDER_DB",
  "PRISM_DATA_DIR",
  "PRISM_ENV_PATH",
  "PRISM_ERROR_ENDPOINT",
  "PRISM_ERROR_REPORTING",
  "PRISM_FEEDBACK_OPT_OUT",
  "PRISM_INSTALL_DIR",
  "PRISM_LOGS_DIR",
  "PRISM_PAYLOAD",
  "PRISM_PLATFORM",
  "PRISM_RELEASE_PUBKEY_FILE",
  "PRISM_REPO",
  "PRISM_SKIP_SETUP",
  "PRISM_TARBALL_INSTALL",
  "PRISM_TELEMETRY",
  "PRISM_VEC0_PATH",
  "PRISM_VERSION",
  "PRISM_WIRE_METER",
  "PRISM_WRAPPER_BIN",
]);

/** Unknown PRISM_* keys present in process.env (typos / retired knobs). */
export function findUnknownProcessEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
  knownConfig: ReadonlySet<string>,
  allowed: ReadonlySet<string> = KNOWN_PROCESS_ENV_PRISM_KEYS,
): string[] {
  return Object.keys(env)
    .filter((key) => key.startsWith("PRISM_") && !allowed.has(key) && !knownConfig.has(key))
    .sort();
}

/** Scan .env/config.toml/process.env for unknown config keys. */
export function checkUnknownConfigKeys(): DoctorCheck {
  try {
    const known = new Set<string>([...KNOWN_CONFIG_KEYS, ...DB_CONFIG_KEYS.map((s) => s.envKey)]);
    const envPath = getPrismEnvPath();
    const dotEnvKeys = existsSync(envPath)
      ? [...parseDotEnvText(readFileSync(envPath, "utf8")).keys()]
      : [];
    const tomlKeys = [...loadConfigTomlValues(getPrismConfigDir()).values.keys()];
    const unknown = findUnknownConfigKeys({ ".env": dotEnvKeys, "config.toml": tomlKeys }, known);
    const unknownProcessEnv = findUnknownProcessEnvKeys(process.env, known);
    if (unknown.length === 0 && unknownProcessEnv.length === 0) {
      return check(
        "config-unknown-keys",
        "pass",
        "No unknown config keys in .env/config.toml/process.env",
      );
    }
    const parts = [
      ...unknown.map((u) => `${u.layer}: ${u.keys.join(", ")}`),
      ...(unknownProcessEnv.length > 0
        ? [
            `process.env: ${unknownProcessEnv
              .map(
                (key) =>
                  `${key}${nearestKnownKey(key) !== undefined ? ` (did you mean ${nearestKnownKey(key)}?)` : ""}`,
              )
              .join(", ")}`,
          ]
        : []),
    ];
    return check(
      "config-unknown-keys",
      "warn",
      `Unknown keys (not read by engine): ${parts.join("; ")} (manual config edit; not auto-fixed)`,
      { manual: true },
    );
  } catch (err) {
    return check(
      "config-unknown-keys",
      "warn",
      `Could not scan config layers for unknown keys: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
