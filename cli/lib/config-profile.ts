/** `prism config profile` validation, diffing, and install helpers. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import {
  configTomlPath,
  configValueContainsSecret,
  isEnvOnlyConfigTomlKey,
  loadConfigTomlValues,
  parseConfigTomlText,
  parseDotEnvText,
  PROCESS_ENV_AT_STARTUP,
  redactConfigValue,
} from "../../engine/config-toml.js";
import { getPrismConfigDir, getPrismEnvPath, profileDbCollisionError } from "../../engine/paths.js";
import { findDbConfigSpec, parseDbConfigValue } from "../../engine/db-config.js";
import { isValidSolanaPublicKey } from "../../engine/solana-public-key.js";
import { parseConfigBoolean } from "../../engine/config-service.js";
import { stampConfigVersionMarker } from "../../engine/config/version-status.js";
import { recordConfigHistoryViaCli } from "./config-history.js";
import { isKnownConfigKey, nearestKnownKey } from "./config-layers.js";

// ── Profile install ─────────────────────────────────────────────────────────

function bundledProfileDirs(opts: ProfileInstallOptions): string[] {
  const installDir =
    opts.installDir ??
    process.env.PRISM_INSTALL_DIR ??
    join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return [join(opts.cwd ?? process.cwd(), "profiles"), join(installDir, "profiles")];
}

export interface ProfileInstallOptions {
  readonly dryRun?: boolean;
  readonly diff?: boolean;
  readonly force?: boolean;
  readonly configDir?: string;
  readonly envPath?: string;
  readonly cwd?: string;
  readonly installDir?: string;
}

export const YAML_PROFILE_REFUSAL =
  "config v2 uses TOML profiles; run prism config migrate --acknowledge-breaking to convert, or pass a .toml profile";

function isLegacyYamlProfilePath(arg: string): boolean {
  return arg.endsWith(".yaml") || arg.endsWith(".yml");
}

/**
 * Expand a leading `~/` (user-owned local profiles outside the checkout are
 * conventionally referenced that way). Only a leading tilde segment expands;
 * `~user` forms are left untouched rather than guessed.
 */
function expandUserHome(arg: string): string {
  // $HOME first: some runtimes cache os.homedir() at process start, and an
  // operator-supplied HOME (tests, systemd User=) is the intended home.
  const home = process.env.HOME ?? homedir();
  if (arg === "~") return home;
  if (arg.startsWith("~/") || arg.startsWith("~\\")) return join(home, arg.slice(2));
  return arg;
}

/**
 * An explicit `.json`/`.txt`/… profile arg can never parse as TOML tuning
 * config; refuse it by name instead of reporting a misleading "not found".
 * Bare names (no extension) stay valid bundled-profile shorthand.
 */
function unsupportedProfileExtension(arg: string): string | undefined {
  if (isLegacyYamlProfilePath(arg)) return undefined;
  const base = basename(expandUserHome(arg));
  const match = /\.[^/.]+$/.exec(base);
  if (match === null || match[0] === ".toml") return undefined;
  return `Profile must be a .toml file: ${arg} (got ${match[0]})`;
}

/**
 * Resolve a profile arg: explicit path (absolute, relative, or `~/…`) first,
 * else — for bare names only — ./profiles/<name>, then
 * <installDir>/profiles/<name>. Explicit paths never fall back to the
 * bundled directory, so a private local profile can never be silently
 * shadowed by a same-named bundled file.
 */
export function resolveProfilePath(
  arg: string,
  opts: ProfileInstallOptions = {},
): string | undefined {
  if (isLegacyYamlProfilePath(arg)) return undefined;
  const expanded = expandUserHome(arg);
  const variants = expanded.endsWith(".toml") ? [expanded] : [expanded, `${expanded}.toml`];
  const candidates: string[] = [];
  for (const v of variants) candidates.push(v);
  if (!expanded.includes("/") && !expanded.includes("\\")) {
    for (const dir of bundledProfileDirs(opts)) {
      for (const v of variants) candidates.push(join(dir, basename(v)));
    }
  }
  return candidates.find((c) => existsSync(c));
}

export function listBundledProfiles(opts: ProfileInstallOptions = {}): string[] {
  const names = new Set<string>();
  for (const dir of bundledProfileDirs(opts)) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (entry.endsWith(".toml")) names.add(entry);
    }
  }
  return [...names].sort();
}

/** DRAFT profiles (first lines announce themselves) require --force to install. */
export function isDraftProfile(text: string): boolean {
  const head = text.split("\n").slice(0, 10).join("\n");
  return /DRAFT|NOT installed/i.test(head);
}

/** Validate profile values against the DB registry where a spec exists, plus pubkeys. */
export function validateProfileValues(values: ReadonlyMap<string, string>): string[] {
  const errors: string[] = [];
  for (const [key, value] of values) {
    const spec = findDbConfigSpec(key);
    if (spec) {
      const kind: string = spec.kind;
      if (kind === "boolean") {
        if (parseConfigBoolean(value) === undefined && parseDbConfigValue(spec, value) === null) {
          errors.push(`${key}: "${value}" is not a boolean (true/false/yes/no/on/off/1/0)`);
        }
      } else if (parseDbConfigValue(spec, value) === null) {
        errors.push(
          `${key}: "${value}" failed ${kind} validation (see prism config show for the key's kind/default)`,
        );
      }
    }
    if (key === "WATCHLIST_POOLS") {
      for (const entry of value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        if (!isValidSolanaPublicKey(entry)) {
          errors.push(`WATCHLIST_POOLS entry is not a valid Solana public key: ${entry}`);
        }
      }
    }
  }
  return errors;
}

export function diffProfileValues(
  incumbent: ReadonlyMap<string, string>,
  incoming: ReadonlyMap<string, string>,
): string[] {
  const lines: string[] = [];
  for (const key of [...incoming.keys()].sort()) {
    const next = incoming.get(key)!;
    const current = incumbent.get(key);
    if (current === undefined) lines.push(`+ ${key}=${redactConfigValue(key, next)}`);
    else if (current !== next)
      lines.push(`~ ${key}: ${redactConfigValue(key, current)} -> ${redactConfigValue(key, next)}`);
  }
  return lines;
}

export interface ProfileInstallResult {
  readonly ok: boolean;
  readonly messages: ReadonlyArray<string>;
  readonly destPath: string | undefined;
  readonly backupPath: string | undefined;
  readonly resolvedPath: string | undefined;
  readonly dryRun: boolean;
}

type ProfileLoadResult =
  | {
      readonly ok: true;
      readonly resolved: string;
      readonly text: string;
      readonly values: ReadonlyMap<string, string>;
    }
  | { readonly ok: false; readonly error: string };

function unknownProfileKeyDetail(keys: ReadonlyArray<string>): string {
  return keys
    .map((k) => {
      const s = nearestKnownKey(k);
      return s ? `${k} (did you mean ${s}?)` : k;
    })
    .join(", ");
}

function profileKeyRefusal(values: ReadonlyMap<string, string>): string | undefined {
  const secretKeys = [...values.entries()]
    .filter(([key, value]) => isEnvOnlyConfigTomlKey(key) || configValueContainsSecret(value))
    .map(([key]) => key);
  if (secretKeys.length > 0) {
    return `Refusing profile with secret-looking keys (keep secrets in .env only): ${secretKeys.join(", ")}`;
  }
  const unknownKeys = [...values.keys()].filter((k) => !isKnownConfigKey(k));
  if (unknownKeys.length > 0) {
    return `Refusing profile with unknown config keys (not read by engine): ${unknownProfileKeyDetail(unknownKeys)}`;
  }
  return undefined;
}

type ProfileTextRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: string };

function readProfileText(resolved: string): ProfileTextRead {
  try {
    if (!statSync(resolved).isFile()) {
      return {
        ok: false,
        error: `Profile is not a regular file: ${resolved}\nPass a .toml file path to your own profile or a bare bundled profile name.`,
      };
    }
    return { ok: true, text: readFileSync(resolved, "utf8") };
  } catch (err) {
    return {
      ok: false,
      error: `Could not read profile ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function profileNotFoundError(arg: string, opts: ProfileInstallOptions): string {
  const available = listBundledProfiles(opts);
  return `Profile not found: ${arg}\nAvailable bundled profiles: ${available.length > 0 ? available.join(", ") : "(none found)"}\nPass a path to your own profile (absolute, relative, or ~/… — keep private profiles outside the repo) or a bare bundled profile name.`;
}

function validateParsedProfile(
  values: ReadonlyMap<string, string>,
  text: string,
  opts: ProfileInstallOptions,
): string | undefined {
  const keyRefusal = profileKeyRefusal(values);
  if (keyRefusal !== undefined) return keyRefusal;
  const valueErrors = validateProfileValues(values);
  if (valueErrors.length > 0) {
    return `Profile values failed validation: ${valueErrors.join("; ")}`;
  }
  if (values.size === 0) return "Profile contributed no config keys.";
  if (isDraftProfile(text) && opts.force !== true) {
    return "Profile is marked DRAFT / NOT installed — refusing without --force. Pass --force to install it anyway.";
  }
  return undefined;
}

function loadAndValidateProfile(
  arg: string,
  opts: ProfileInstallOptions,
  messages: string[],
): ProfileLoadResult {
  if (isLegacyYamlProfilePath(arg)) {
    return { ok: false, error: YAML_PROFILE_REFUSAL };
  }
  const extensionError = unsupportedProfileExtension(arg);
  if (extensionError !== undefined) {
    return { ok: false, error: extensionError };
  }
  const resolved = resolveProfilePath(arg, opts);
  if (!resolved) return { ok: false, error: profileNotFoundError(arg, opts) };
  const read = readProfileText(resolved);
  if (!read.ok) return { ok: false, error: read.error };
  const parsed = parseConfigTomlText(read.text);
  for (const w of parsed.warnings) messages.push(`[config-toml] ${w}`);
  if (parsed.parseError !== null) {
    return {
      ok: false,
      error: `Profile TOML parse failed (${resolved}): ${parsed.parseError} — fix the file and retry; nothing was installed.`,
    };
  }
  const validationError = validateParsedProfile(parsed.values, read.text, opts);
  if (validationError !== undefined) return { ok: false, error: validationError };
  return { ok: true, resolved, text: read.text, values: parsed.values };
}

/**
 * Config lanes the engine refuses to load outside paper trading
 * (engine/config-service.ts dies on SOL_BID_RESEARCH_ENABLED /
 * SUPPORT_RANGE_ENABLED / HEDGE_SHADOW_ENABLED with PAPER_TRADING=false).
 * Checked by VALUE here so an arbitrarily named user-owned local profile
 * fails at install time with a clear message instead of killing the next
 * engine start.
 */
export const PAPER_ONLY_PROFILE_KEYS: ReadonlyArray<string> = [
  "SOL_BID_RESEARCH_ENABLED",
  "SUPPORT_RANGE_ENABLED",
  "HEDGE_SHADOW_ENABLED",
];

function effectivePaperTradingRaw(
  values: ReadonlyMap<string, string>,
  dotEnv: ReadonlyMap<string, string>,
  incumbent: ReadonlyMap<string, string>,
): string | undefined {
  // Layer precedence for the incoming config.toml: process env > .env >
  // the incoming profile values > the incumbent config.toml.
  return (
    process.env.PAPER_TRADING ??
    dotEnv.get("PAPER_TRADING") ??
    values.get("PAPER_TRADING") ??
    incumbent.get("PAPER_TRADING")
  );
}

function profilePaperGuardError(
  resolved: string,
  values: ReadonlyMap<string, string>,
  dotEnv: ReadonlyMap<string, string>,
  incumbent: ReadonlyMap<string, string>,
): string | undefined {
  const effectivePaperRaw = effectivePaperTradingRaw(values, dotEnv, incumbent);
  const isLive = parseConfigBoolean(effectivePaperRaw ?? "") === false;
  if (!isLive) return undefined;
  // A paper-* profile must never silently land on a live box.
  if (basename(resolved).startsWith("paper-")) {
    return `Refusing to install paper profile ${basename(resolved)} while PAPER_TRADING=false (live). Switch to paper first or install a live profile.`;
  }
  const paperOnlyKeys = PAPER_ONLY_PROFILE_KEYS.filter(
    (key) => parseConfigBoolean(values.get(key) ?? "") === true,
  );
  if (paperOnlyKeys.length > 0) {
    return `Refusing to install profile ${resolved}: ${paperOnlyKeys.join(", ")} is paper-only but PAPER_TRADING=false (live). Remove those keys or switch to paper first.`;
  }
  return undefined;
}

function profileShadowLines(
  values: ReadonlyMap<string, string>,
  dotEnv: ReadonlyMap<string, string>,
  messages: string[],
): void {
  // Shadow report (higher layers win over config.toml) — before any write.
  const envShadowed = [...values.keys()]
    .filter((k) => PROCESS_ENV_AT_STARTUP[k] !== undefined || process.env[k] !== undefined)
    .sort();
  const dotEnvShadowed = [...values.keys()].filter((k) => dotEnv.has(k)).sort();
  if (envShadowed.length > 0) messages.push(`shadowed by env: ${envShadowed.join(", ")}`);
  if (dotEnvShadowed.length > 0) messages.push(`shadowed by .env: ${dotEnvShadowed.join(", ")}`);
}

function writeProfileFile(dest: string, text: string, messages: string[]): string | undefined {
  let backupPath: string | undefined;
  if (existsSync(dest)) {
    backupPath = `${dest}.bak.${Date.now()}`;
    writeFileSync(backupPath, readFileSync(dest, "utf8"), { mode: 0o600, flag: "wx" });
    chmodSync(backupPath, 0o600);
    messages.push(`Backup of incumbent profile: ${backupPath}`);
  }
  // Installed config.toml always carries the current config-version marker,
  // even when the source profile omits it or was written by an older Prism.
  writeFileSync(dest, stampConfigVersionMarker(text), { mode: 0o600 });
  chmodSync(dest, 0o600);
  return backupPath;
}

function profileFailResult(
  messages: string[],
  opts: ProfileInstallOptions,
  error: string,
  resolvedPath?: string,
  destPath?: string,
): ProfileInstallResult {
  messages.push(error);
  return {
    ok: false,
    messages,
    dryRun: opts.dryRun === true || opts.diff === true,
    backupPath: undefined,
    resolvedPath,
    destPath,
  };
}

interface ProfileLayers {
  readonly dest: string;
  readonly dotEnv: Map<string, string>;
  readonly incumbent: ReadonlyMap<string, string>;
}

function loadProfileLayers(configDir: string, envPath: string): ProfileLayers {
  const dotEnv = existsSync(envPath)
    ? parseDotEnvText(readFileSync(envPath, "utf8"))
    : new Map<string, string>();
  return {
    dest: configTomlPath(configDir),
    dotEnv,
    incumbent: loadConfigTomlValues(configDir).values,
  };
}

function reportProfileDiff(
  resolved: string,
  dest: string,
  incumbent: ReadonlyMap<string, string>,
  values: ReadonlyMap<string, string>,
  messages: string[],
): void {
  messages.push(`Profile diff (${resolved} -> ${dest}):`);
  const diff = diffProfileValues(incumbent, values);
  if (diff.length === 0) messages.push("  (no changes vs incumbent config.toml)");
  for (const line of diff) messages.push(`  ${line}`);
}

export function runProfileInstall(
  arg: string,
  opts: ProfileInstallOptions = {},
): ProfileInstallResult {
  const messages: string[] = [];
  const load = loadAndValidateProfile(arg, opts, messages);
  if (!load.ok) return profileFailResult(messages, opts, load.error);
  const { resolved, text, values } = load;

  const configDir = opts.configDir ?? getPrismConfigDir();
  const envPath = opts.envPath ?? getPrismEnvPath();
  const { dest, dotEnv, incumbent } = loadProfileLayers(configDir, envPath);

  const paperError = profilePaperGuardError(resolved, values, dotEnv, incumbent);
  if (paperError) return profileFailResult(messages, opts, paperError, resolved, dest);

  const collision = profileDbCollisionError(configDir);
  if (collision !== null) {
    return profileFailResult(messages, opts, collision, resolved, dest);
  }

  profileShadowLines(values, dotEnv, messages);
  const dryRun = opts.dryRun === true || opts.diff === true;
  if (opts.diff === true) reportProfileDiff(resolved, dest, incumbent, values, messages);
  if (dryRun) {
    messages.push(
      `Dry run — would install ${resolved} -> ${dest} (${values.size} keys). No files written.`,
    );
    return {
      ok: true,
      messages,
      destPath: dest,
      resolvedPath: resolved,
      dryRun: true,
      backupPath: undefined,
    };
  }

  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const backupPath = writeProfileFile(dest, text, messages);
  messages.push(`Installed profile ${resolved} -> ${dest} (${values.size} keys).`);
  messages.push("Restart the engine to apply (config loads at startup). Secrets stay in .env.");
  return { ok: true, messages, destPath: dest, resolvedPath: resolved, dryRun: false, backupPath };
}

const PROFILE_ERROR_PREFIXES: ReadonlyArray<string> = [
  "Refusing",
  "Profile values",
  "Profile not found",
  "Profile contributed",
  "Profile is marked",
  "Profile TOML parse failed",
  "Profile must be a .toml file",
  "Profile is not a regular file",
  "Could not read profile",
  "config v2 uses TOML profiles",
];

function isProfileErrorLine(line: string): boolean {
  return PROFILE_ERROR_PREFIXES.some((prefix) => line.startsWith(prefix));
}

export const profileCommand = new Command("profile")
  .description(
    "Install a TOML profile as <config-dir>/config.toml (non-secret strategy config; secrets stay in .env)",
  )
  .argument("<path>", "path to a TOML profile file, or a bare bundled profile name")
  .option("--dry-run", "Report shadow/diff and stop — write nothing")
  .option("--diff", "Print the key diff vs incumbent config.toml (implies --dry-run)")
  .option("--force", "Install a DRAFT-marked profile anyway")
  .addHelpText(
    "after",
    `
Format rules:
  Flat ENV-style keys only (SCAN_INTERVAL_MS = 60000). Nested sections are
  organizational. No secrets (API/WALLET keys) — those stay in .env.
  Unknown keys are refused with a nearest-match suggestion.
  The profile must be a regular .toml file: pass an absolute path, a relative
  path, or a ~/… path to your own profile anywhere on disk, or a bare bundled
  profile name. Bare names resolve to ./profiles/<name> then
  <install-dir>/profiles/<name> (bundled profiles: default, conservative,
  balanced, research, paper-rwa).
  Keep private/user-owned profiles outside the public repo checkout — cite
  them by path (e.g. prism config profile ~/my-profiles/mine.toml).
  DRAFT / "NOT installed" profiles require --force.
  paper-* profiles, and profiles enabling paper-only lanes
  (SOL_BID_RESEARCH_ENABLED / SUPPORT_RANGE_ENABLED / HEDGE_SHADOW_ENABLED),
  refuse to install while PAPER_TRADING=false.
Optional lanes are enabled by their config keys in your own profile; see
docs/environment.md for the key reference.`,
  )
  .action(async (path: string, opts: { dryRun?: boolean; diff?: boolean; force?: boolean }) => {
    const result = runProfileInstall(path, {
      dryRun: opts.dryRun === true,
      diff: opts.diff === true,
      force: opts.force === true,
    });
    for (const line of result.messages) {
      if (isProfileErrorLine(line)) console.error(line);
      else console.log(line);
    }
    if (!result.ok) {
      process.exitCode = 1;
      return;
    }
    if (result.dryRun) return;
    await recordConfigHistoryViaCli({
      source: "profile-install",
      label: result.resolvedPath !== undefined ? basename(result.resolvedPath) : null,
    });
  });
