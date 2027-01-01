/** Doctor config-key and entry-cap checks. */
import { existsSync, readFileSync } from "node:fs";
import { getPrismConfigDir, getPrismEnvPath } from "../../engine/paths.js";
import {
  diagnoseEntryCapConflicts,
  formatEntryCapConflict,
} from "../../engine/config-conflicts.js";
import { ENTRY_SIZE_FLOOR_USD, ENTRY_SIZE_TVL_FRACTION } from "../../engine/entry-sizing.js";
import {
  capitalDeploymentPlanFromConfigReplay,
  type CapitalDeploymentPlan,
} from "../../engine/capital-deployment.js";
import { shouldDiscoverPools } from "../../engine/pool-policy.js";
import {
  KNOWN_CONFIG_KEYS,
  configWarnings,
  parseConfigBoolean,
  type ConfigWarning,
} from "../../engine/config-service.js";
import { isRetiredConfigKey } from "../../engine/config/fields.js";
import { DB_CONFIG_KEYS } from "../../engine/db-config.js";
import {
  PROCESS_ENV_AT_STARTUP,
  loadConfigTomlValues,
  parseDotEnvText,
} from "../../engine/config-toml.js";
import { loadPrismTomlLayer } from "../../engine/config/prism-toml.js";
import { inspectProfileDirPairing } from "../../engine/paths.js";
import { inspectConfigVersion } from "../../engine/config/version-status.js";
import { nearestKnownKey } from "../config.js";
import { prismShadowWarnings } from "./config-layers.js";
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
    .map((w) =>
      w.replacement !== undefined
        ? `${w.name}="${w.raw}" (deprecated; use ${w.replacement})`
        : `${w.name}="${w.raw}" (applied ${String(w.applied)})`,
    )
    .join("; ");
  const deprecatedCount = warnings.filter((w) => w.replacement !== undefined).length;
  const fallbackCount = warnings.length - deprecatedCount;
  const summary =
    fallbackCount === 0
      ? `${deprecatedCount} deprecated config key(s): ${detail}`
      : `${fallbackCount} config value(s) fell back to defaults: ${detail}`;
  return check("config-warnings", "warn", summary);
}

interface EntryCapDoctorConfig {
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
  readonly minRangeHalfWidthPct?: number | undefined;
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
    minRangeHalfWidthPct: config.minRangeHalfWidthPct,
  });
  if (conflicts.length > 0) {
    return check("entry-cap", "warn", conflicts.map(formatEntryCapConflict).join(" | "));
  }
  if (effectiveMinTicket <= 0 && minTicketPct <= 0) {
    return check("entry-cap", "pass", "MIN_ENTRY_SIZE_USD / MIN_ENTRY_SIZE_PCT disabled (0)");
  }
  return entryCapPassCheck(config, effectiveMinTicket, equityUsd);
}

interface CapitalDeploymentDoctorConfig {
  readonly paperTrading: boolean;
  readonly paperPortfolioUsd: number;
  readonly maxOpenPositions?: number | undefined;
  readonly entrySizeFloorUsd?: number | undefined;
  readonly minEntrySizeUsd?: number | undefined;
  readonly minEntrySizePct?: number | undefined;
  readonly maxEntrySizeUsd?: number | undefined;
  readonly maxEntrySizePct?: number | undefined;
  readonly entrySizeWalletFraction?: number | undefined;
  readonly entrySizeTvlFraction?: number | undefined;
  readonly maxPerPoolAllocationPct?: number | undefined;
  readonly entrySizingMode?: string | undefined;
  readonly minPoolTvlUsd?: number | undefined;
  readonly marketScanMinTvlUsd?: number | undefined;
  readonly marketScanEnabled?: boolean | undefined;
}

function deploymentDoctorKnownCheck(plan: CapitalDeploymentPlan): DoctorCheck {
  const warnings = plan.warnings.filter((w) => !w.startsWith("Capital deployment plan unknown"));
  if (warnings.length > 0) {
    return check("capital-deployment", "warn", warnings.join(" | "));
  }
  const refTvl =
    plan.referencePoolTvlUsd === null
      ? "no reference TVL"
      : `reference TVL $${plan.referencePoolTvlUsd.toFixed(2)}`;
  return check(
    "capital-deployment",
    "pass",
    `Caps across ${plan.slotsMax ?? 0} slot(s) can deploy up to $${(plan.structuralMaxDeployedUsd ?? 0).toFixed(2)} ` +
      `(${(plan.structuralDeploymentPct ?? 0).toFixed(1)}% of equity) at ${refTvl}; binding: ${plan.bindingConstraint}`,
  );
}

function configuredTvlFraction(value: number | undefined): number {
  if (value != null && Number.isFinite(value) && value > 0) return value;
  return ENTRY_SIZE_TVL_FRACTION;
}

function deploymentDoctorLiveBandCheck(
  plan: CapitalDeploymentPlan,
  config: CapitalDeploymentDoctorConfig,
): DoctorCheck | null {
  const tvlCap = plan.tvlFractionCapUsd;
  const staticMax = plan.staticMaxUsd;
  const refTvlUsd = plan.referencePoolTvlUsd;
  if (tvlCap === null || staticMax === null || refTvlUsd === null || tvlCap >= staticMax) {
    return null;
  }
  const fraction = configuredTvlFraction(config.entrySizeTvlFraction);
  const requiredTvl = staticMax / fraction;
  return check(
    "capital-deployment",
    "warn",
    `Ticket band requires higher TVL: ENTRY_SIZE_TVL_FRACTION caps tickets at $${tvlCap.toFixed(2)} on ` +
      `minimum-TVL pools ($${refTvlUsd.toFixed(2)}), below MAX_ENTRY_SIZE_USD $${staticMax.toFixed(2)} — ` +
      `a $${staticMax.toFixed(2)} ticket needs pool TVL >= $${requiredTvl.toFixed(2)}; ` +
      `run 'prism status' for the equity-based deployment plan (needs operator approval to change)`,
  );
}

/**
 * Structural capital-deployment check (PR-3, diagnostic only; never changes
 * a limit). Paper evaluates the empty-book ceiling against
 * PAPER_PORTFOLIO_USD. Live equity is not read offline: the check still
 * warns when the TVL fraction alone caps tickets below the static max at
 * the minimum admissible TVL (the live-bidask ticket-band mismatch).
 */
export function checkCapitalDeploymentConfig(config: CapitalDeploymentDoctorConfig): DoctorCheck {
  const equityUsd = config.paperTrading ? config.paperPortfolioUsd : null;
  const plan = capitalDeploymentPlanFromConfigReplay(config, {
    equityUsd,
    cashUsd: equityUsd,
    deployedUsd: 0,
    slotsMax: config.maxOpenPositions ?? null,
    slotsUsed: 0,
  });
  if (plan.known) return deploymentDoctorKnownCheck(plan);
  // Offline live (or invalid paper basis): equity-based caps are unknown, but
  // the TVL-fraction-vs-static-max band is config-only evidence.
  const bandCheck = deploymentDoctorLiveBandCheck(plan, config);
  if (bandCheck !== null) return bandCheck;
  return check(
    "capital-deployment",
    "pass",
    "Equity unknown to offline doctor; run 'prism status' for the equity-based deployment plan",
  );
}

interface UnknownKeysByLayer {
  readonly layer: string;
  readonly keys: ReadonlyArray<string>;
}

/** Layer keys the engine never reads and that were never retired (not in the
 *  known registry or DB allowlist). Retired keys are reported separately by
 *  `findRetiredConfigKeys` — an upgrade must not read as a typo. */
export function findUnknownConfigKeys(
  layers: Readonly<Record<string, Iterable<string>>>,
  known: ReadonlySet<string>,
): UnknownKeysByLayer[] {
  const out: UnknownKeysByLayer[] = [];
  for (const [layer, keys] of Object.entries(layers)) {
    const unknown = [...keys].filter((k) => !known.has(k) && !isRetiredConfigKey(k)).sort();
    if (unknown.length > 0) out.push({ layer, keys: unknown });
  }
  return out;
}

/** Layer keys that were valid config once and have since been retired. */
export function findRetiredConfigKeys(
  layers: Readonly<Record<string, Iterable<string>>>,
): UnknownKeysByLayer[] {
  const out: UnknownKeysByLayer[] = [];
  for (const [layer, keys] of Object.entries(layers)) {
    const retired = [...keys].filter((k) => isRetiredConfigKey(k)).sort();
    if (retired.length > 0) out.push({ layer, keys: retired });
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

/** Config-file version marker vs the version this Prism understands. */
export function checkConfigVersion(configDir: string = getPrismConfigDir()): DoctorCheck {
  try {
    const status = inspectConfigVersion(configDir);
    if (status.state === "uninitialized") {
      return check("config-version", "pass", status.summary);
    }
    if (status.state === "current") {
      return check("config-version", "pass", status.summary);
    }
    const next = status.commands.length > 0 ? ` Next: ${status.commands.join(" then ")}` : "";
    return check("config-version", "warn", `${status.warning ?? status.summary}${next}`, {
      manual: true,
    });
  } catch (err) {
    return check(
      "config-version",
      "warn",
      `Could not inspect config version: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Profile config-dir/data-dir pairing + DB collision check (advisory only). */
export function checkProfileDataDirPairing(
  env: Readonly<Record<string, string | undefined>> = process.env,
): DoctorCheck {
  try {
    const pairing = inspectProfileDirPairing(env);
    const problems: string[] = [];
    if (pairing.mismatch !== null) problems.push(pairing.mismatch);
    if (pairing.collision !== null) problems.push(pairing.collision);
    if (problems.length === 0) {
      return check(
        "profile-pairing",
        "pass",
        `DB ${pairing.dbPath} is under data dir ${pairing.dataDir}`,
      );
    }
    const fix = pairing.fix !== null ? ` Fix: ${pairing.fix}` : "";
    return check("profile-pairing", "warn", `${problems.join("; ")}.${fix}`, { manual: true });
  } catch (err) {
    return check(
      "profile-pairing",
      "warn",
      `Could not inspect profile data-dir pairing: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Strict prism.toml schema/loader diagnostic (invalid file is ignored whole). */
export function checkPrismTomlConfig(): DoctorCheck {
  try {
    const layer = loadPrismTomlLayer(getPrismConfigDir());
    if (!layer.present)
      return check("prism-toml", "pass", "prism.toml not present (legacy layers apply)");
    if (layer.parseError !== null) {
      return check("prism-toml", "warn", `${layer.parseError} — file ignored; lower layers apply`, {
        manual: true,
      });
    }
    if (layer.warnings.length > 0) {
      return check("prism-toml", "warn", layer.warnings.join("; "), { manual: true });
    }
    return check(
      "prism-toml",
      "pass",
      `prism.toml valid (preset: ${layer.presetName ?? "none"}, rpc.provider: ${layer.provider ?? "keyless"})`,
    );
  } catch (err) {
    return check(
      "prism-toml",
      "warn",
      `Could not load prism.toml: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Tier 0 env/.env/config.toml pins shadowed by prism.toml. */
export function checkPrismShadowedConfig(): DoctorCheck {
  try {
    const configDir = getPrismConfigDir();
    const envPath = getPrismEnvPath();
    const dotEnv = existsSync(envPath)
      ? parseDotEnvText(readFileSync(envPath, "utf8"))
      : new Map<string, string>();
    const toml = loadConfigTomlValues(configDir).values;
    const prism = loadPrismTomlLayer(configDir);
    const warnings = prismShadowWarnings({
      rawEnv: PROCESS_ENV_AT_STARTUP,
      dotEnv,
      toml,
      db: new Map(),
      prismToml: prism.parseError === null ? prism.explicit : new Map(),
      preset: prism.parseError === null ? prism.preset : new Map(),
    });
    if (warnings.length === 0) {
      return check("config-shadowed", "pass", "No prism.toml-shadowed layer pins");
    }
    return check("config-shadowed", "warn", warnings.join(" | "), { manual: true });
  } catch (err) {
    return check(
      "config-shadowed",
      "warn",
      `Could not check shadowed config layers: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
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
    const layers = { ".env": dotEnvKeys, "config.toml": tomlKeys };
    const unknown = findUnknownConfigKeys(layers, known);
    const retired = findRetiredConfigKeys(layers);
    const unknownProcessEnv = findUnknownProcessEnvKeys(process.env, known).filter(
      (key) => !isRetiredConfigKey(key),
    );
    const retiredNote =
      retired.length > 0
        ? ` Retired and ignored (safe to delete): ${retired
            .map((r) => `${r.layer}: ${r.keys.join(", ")}`)
            .join("; ")}.`
        : "";
    if (unknown.length === 0 && unknownProcessEnv.length === 0) {
      return check(
        "config-unknown-keys",
        "pass",
        `No unknown config keys in .env/config.toml/process.env.${retiredNote}`,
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
