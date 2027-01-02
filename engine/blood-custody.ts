/**
 * Central environment custody for every Blood child process.
 *
 * Blood is a pre-alpha native lane with no audited crypto/TLS surface, so a
 * child must never inherit `process.env`: wallet keys, API keys, RPC URLs with
 * embedded credentials and harness tokens all have to stay in the TypeScript
 * supervisor. Every runtime spawn (kernel worker `serve`, frame/query
 * `execFile`, the DI sidecar supervisor and the orchestrator supervisor) builds
 * its child environment through `bloodChildEnv`, which emits a fixed minimal
 * allowlist plus explicitly non-secret `PRISM_BLOOD_*` operational/test vars.
 *
 * A `PRISM_BLOOD_*_PASS_ENV` passthrough is accepted only for names that are
 * plainly non-secret; secret-shaped names, secret-shaped values and nested
 * passthrough control variables are refused with a structured issue. The
 * spawn-time builder re-checks every value as defense in depth, so a config
 * carried over from an older release still cannot leak.
 *
 * Offline developer tooling under `scripts/blood/` runs on a developer machine
 * against a locally built compiler and is deliberately out of this runtime
 * custody boundary.
 */

/** Names every Blood child needs to find its loader/libraries and locale. */
const BLOOD_CHILD_BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "LD_LIBRARY_PATH",
] as const;

/**
 * Strictly non-secret `PRISM_BLOOD_*` operational/test variables a child may
 * legitimately read. Keep this list explicit: a wildcard would re-open the
 * inheritance hole one variable at a time.
 */
const BLOOD_CHILD_OPERATIONAL_ENV_KEYS = ["PRISM_BLOOD_SHIM_REQUEST_LOG"] as const;

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PASS_ENV_SUFFIX = "_PASS_ENV";

/**
 * Secret-shaped env NAME pattern. Deliberately broad: `HELIUS_API_KEY`,
 * `WALLET_PRIVATE_KEY`, `TELEGRAM_BOT_TOKEN`, `SOLANA_SEND_TX_RPC_URL`,
 * webhook URLs, auth headers, mnemonics and seeds all match. Generic `PASS`
 * is not matched on its own (that would reject `SAFE_PASSTHROUGH`); password
 * shapes are matched explicitly and `*_PASS_ENV` control variables are
 * rejected separately by `isBloodPassEnvControlKey`.
 */
const SECRET_ENV_NAME_RE =
  /(?:PRIVATE|SECRET|TOKEN|PASSWORD|PASSPHRASE|PASSCODE|KEY|WALLET|CREDENTIAL|AUTH|BEARER|MNEMONIC|SEED|WEBHOOK|RPC_URL)/i;

const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const STRIPE_SECRET_RE = /^(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}$/;
const HEX_KEY_RE = /^[0-9a-f]{64,}$/i;
const BASE58_KEY_RE = /^[1-9A-HJ-NP-Za-km-z]{80,}$/;
const JSON_SECRET_RE = /"(?:privateKey|secretKey|mnemonic|seedPhrase)"\s*:/i;

type BloodPassEnvRejectionReason =
  | "invalid_name"
  | "control_variable"
  | "secret_name"
  | "secret_value";

interface BloodPassEnvRejection {
  readonly key: string;
  readonly reason: BloodPassEnvRejectionReason;
}

interface BloodChildEnvOptions {
  /** Non-secret names explicitly allowed through (`PASS_ENV` config). */
  readonly passEnvKeys?: readonly string[] | undefined;
}

interface BloodChildEnvResult {
  /** The complete environment handed to `spawn`/`execFile`. */
  readonly env: Readonly<Record<string, string>>;
  /** Explicit passthrough entries refused at spawn time (names only). */
  readonly rejected: readonly BloodPassEnvRejection[];
}

/** True when an env name matches a credential-bearing shape. */
export function isSecretBloodEnvKey(key: string): boolean {
  return SECRET_ENV_NAME_RE.test(key);
}

/** True for the `*_PASS_ENV` control variables themselves (never child env). */
function isBloodPassEnvControlKey(key: string): boolean {
  return key.toUpperCase().endsWith(PASS_ENV_SUFFIX);
}

/**
 * Conservative secret-value heuristic for passthrough values: PEM private-key
 * blocks, provider key prefixes, raw hex/base58 keys and embedded JSON key
 * material. Paths, booleans, numbers and ordinary test labels stay allowed.
 */
function looksLikeSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 16) return false;
  return (
    PRIVATE_KEY_BLOCK_RE.test(trimmed) ||
    STRIPE_SECRET_RE.test(trimmed) ||
    HEX_KEY_RE.test(trimmed) ||
    BASE58_KEY_RE.test(trimmed) ||
    JSON_SECRET_RE.test(trimmed)
  );
}

function rejection(key: string, reason: BloodPassEnvRejectionReason): BloodPassEnvRejection {
  return { key, reason };
}

function baseChildEnv(source: Readonly<Record<string, string | undefined>>) {
  const env: Record<string, string> = {};
  for (const key of BLOOD_CHILD_BASE_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function addOperationalEnv(
  source: Readonly<Record<string, string | undefined>>,
  env: Record<string, string>,
  rejected: BloodPassEnvRejection[],
): void {
  for (const key of BLOOD_CHILD_OPERATIONAL_ENV_KEYS) {
    const value = source[key];
    if (value === undefined) continue;
    if (looksLikeSecretValue(value)) {
      rejected.push(rejection(key, "secret_value"));
      continue;
    }
    env[key] = value;
  }
}

function addPassEnv(
  source: Readonly<Record<string, string | undefined>>,
  passEnvKeys: readonly string[],
  env: Record<string, string>,
  rejected: BloodPassEnvRejection[],
): void {
  for (const key of passEnvKeys) {
    if (!ENV_NAME_RE.test(key)) {
      rejected.push(rejection(key, "invalid_name"));
      continue;
    }
    if (isBloodPassEnvControlKey(key)) {
      rejected.push(rejection(key, "control_variable"));
      continue;
    }
    if (isSecretBloodEnvKey(key)) {
      rejected.push(rejection(key, "secret_name"));
      continue;
    }
    const value = source[key];
    if (value === undefined) continue;
    if (looksLikeSecretValue(value)) {
      rejected.push(rejection(key, "secret_value"));
      continue;
    }
    env[key] = value;
  }
}

/**
 * Build the minimal Blood child environment. Never spreads `source`: only the
 * fixed base allowlist, the explicit operational allowlist, and validated
 * passthrough names survive.
 */
export function bloodChildEnv(
  source: Readonly<Record<string, string | undefined>>,
  options: BloodChildEnvOptions = {},
): BloodChildEnvResult {
  const env = baseChildEnv(source);
  const rejected: BloodPassEnvRejection[] = [];
  addOperationalEnv(source, env, rejected);
  addPassEnv(source, options.passEnvKeys ?? [], env, rejected);
  return { env, rejected };
}

/**
 * Parse and validate a `PRISM_BLOOD_*_PASS_ENV` list. Invalid names,
 * passthrough control variables and secret-shaped names/values are reported as
 * issues (names only, never values) and never returned, so a supervisor's
 * effective config only ever contains keys that are safe to hand to the child.
 */
export function readBloodPassEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
  controlKey: string,
  issues: string[],
): string[] {
  const raw = env[controlKey];
  if (raw === undefined || raw.trim() === "") return [];
  const keys: string[] = [];
  for (const part of raw.split(",")) {
    const key = part.trim();
    if (key.length === 0) continue;
    if (!ENV_NAME_RE.test(key)) {
      issues.push(`${controlKey} entry ${JSON.stringify(key)} is not an env name`);
      continue;
    }
    if (isBloodPassEnvControlKey(key)) {
      issues.push(`${controlKey} entry ${key} is a passthrough control variable — refused`);
      continue;
    }
    if (isSecretBloodEnvKey(key)) {
      issues.push(`${controlKey} entry ${key} looks secret-bearing — refused`);
      continue;
    }
    const value = env[key];
    if (value !== undefined && looksLikeSecretValue(value)) {
      issues.push(`${controlKey} entry ${key} carries a secret-shaped value — refused`);
      continue;
    }
    keys.push(key);
  }
  return keys;
}
