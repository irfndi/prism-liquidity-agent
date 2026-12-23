/**
 * Signed strategy config packs (marketplace Mode A, local foundation).
 *
 * A pack is a versioned, creator-signed TOML profile plus metadata. Two
 * invariants are enforced at every boundary (build, verify, install):
 *
 *  - **Strict strategy allowlist:** only known non-secret, non-infra config
 *    keys survive; wallet/API/RPC/cloud/update-authority keys, URLs, paths and
 *    unknown keys are rejected fail-closed (never silently stripped).
 *  - **Paper-first:** a pack can never disable `PAPER_TRADING`; setting it to
 *    anything but `true` is rejected, and `preparePackInstallToml` always
 *    writes `PAPER_TRADING = true` at the installed profile layer. Moving to
 *    live trading is an explicit local `.env`/operator action.
 *
 * Signature: Ed25519 over the versioned domain separator
 * `prism-config-pack-v1:` followed by the UTF-8 hex SHA-256 digest of the
 * canonical (key-sorted) unsigned pack content. The digest and signature are
 * excluded from the hashed content itself.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { isRetiredConfigKey, KNOWN_CONFIG_KEYS } from "./config/fields.js";
import {
  configValueContainsSecret,
  isSecretConfigKey,
  isUrlConfigKey,
  parseConfigTomlText,
  redactConfigValue,
} from "./config-toml.js";
import { compareVersions, isValidVersion } from "./semver-utils.js";
import type { JsonValue } from "./types.js";

export const CONFIG_PACK_SCHEMA_VERSION = 1 as const;
export type ConfigPackSchemaVersion = typeof CONFIG_PACK_SCHEMA_VERSION;

export type ConfigPackKeyMaterial = string | Buffer | KeyObject;

export interface ConfigPackV1 {
  readonly schemaVersion: ConfigPackSchemaVersion;
  readonly packId: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly creatorHandle: string;
  readonly creatorPubkeyPem: string;
  readonly minEngineVersion: string;
  readonly createdAt: string;
  readonly changelog?: string;
  readonly profileToml: string;
  readonly sha256: string;
  readonly signature: string;
}

export interface ConfigPackInput {
  readonly schemaVersion?: ConfigPackSchemaVersion;
  readonly packId: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly creatorHandle: string;
  readonly creatorPubkeyPem?: string;
  readonly minEngineVersion: string;
  readonly createdAt: string;
  readonly changelog?: string;
  readonly profileToml: string;
}

export type ConfigPackErrorCode =
  | "invalid_schema"
  | "invalid_field"
  | "invalid_date"
  | "invalid_version"
  | "invalid_profile_toml"
  | "empty_profile"
  | "forbidden_key"
  | "paper_only_violation"
  | "invalid_key"
  | "digest_mismatch"
  | "untrusted_pubkey"
  | "signature_invalid"
  | "engine_version_incompatible"
  | "invalid_engine_version";

export class ConfigPackError extends Error {
  readonly code: ConfigPackErrorCode;

  constructor(code: ConfigPackErrorCode, reason: string) {
    super(reason);
    this.name = "ConfigPackError";
    this.code = code;
  }
}

export interface VerifyConfigPackOptions {
  readonly currentEngineVersion: string;
  readonly trustedPubkeyPem?: string | undefined;
}

export interface ConfigPackDiff {
  readonly added: ReadonlyArray<{ readonly key: string; readonly value: string }>;
  readonly changed: ReadonlyArray<{
    readonly key: string;
    readonly from: string;
    readonly to: string;
  }>;
  readonly removed: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}

export type ConfigPackVerifyResult =
  | {
      readonly ok: true;
      readonly pack: ConfigPackV1;
      readonly parsedKeys: ReadonlyMap<string, string>;
    }
  | {
      readonly ok: false;
      readonly code: ConfigPackErrorCode;
      readonly reason: string;
    };

interface PackFields {
  readonly schemaVersion: ConfigPackSchemaVersion;
  readonly packId: string;
  readonly version: string;
  readonly title: string;
  readonly description?: string;
  readonly creatorHandle: string;
  readonly creatorPubkeyPem: string;
  readonly minEngineVersion: string;
  readonly createdAt: string;
  readonly changelog?: string;
  readonly profileToml: string;
}

interface ValidatedPack {
  readonly fields: PackFields;
  readonly values: ReadonlyMap<string, string>;
  readonly canonicalProfileToml: string;
}

interface ExtractedPackRecord {
  readonly fields: PackFields;
  readonly sha256: string;
  readonly signature: string;
}

interface MutablePackFields {
  schemaVersion: ConfigPackSchemaVersion;
  packId: string;
  version: string;
  title: string;
  description?: string;
  creatorHandle: string;
  creatorPubkeyPem: string;
  minEngineVersion: string;
  createdAt: string;
  changelog?: string;
  profileToml: string;
}

interface MutablePack {
  schemaVersion: ConfigPackSchemaVersion;
  packId: string;
  version: string;
  title: string;
  description?: string;
  creatorHandle: string;
  creatorPubkeyPem: string;
  minEngineVersion: string;
  createdAt: string;
  changelog?: string;
  profileToml: string;
  sha256: string;
  signature: string;
}

interface SanitizedProfile {
  readonly values: ReadonlyMap<string, string>;
  readonly canonicalToml: string;
}

const KNOWN_KEY_SET: ReadonlySet<string> = new Set(KNOWN_CONFIG_KEYS);
const PACK_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const CREATOR_HANDLE_PATTERN = /^@?[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const HEX_PUBLIC_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const CONFIG_PACK_SIGNING_DOMAIN = "prism-config-pack-v1:";
const ISO_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})(?:T|$)/;
const MIN_CREATED_AT_YEAR = 1970;
const MAX_CREATED_AT_YEAR = 9999;
const MAX_TITLE_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_CHANGELOG_LENGTH = 4000;
const MAX_CREATED_AT_LENGTH = 64;
const BASE64_SIGNATURE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const PACK_FIELD_NAMES: ReadonlySet<string> = new Set([
  "schemaVersion",
  "packId",
  "version",
  "title",
  "description",
  "creatorHandle",
  "creatorPubkeyPem",
  "minEngineVersion",
  "createdAt",
  "changelog",
  "profileToml",
  "sha256",
  "signature",
]);

const FORBIDDEN_PROFILE_KEY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^WALLET_/, "wallet key"],
  [/PRIVATE_KEY/, "private key"],
  [/^HELIUS_/, "provider credential"],
  [/^RPC_|_RPC_|_RPC$|^SOLANA_RPC_/, "RPC configuration"],
  [/API_KEY|API_SECRET/, "provider credential"],
  [/^CLOUDFLARE_/, "Cloudflare infrastructure"],
  [/^TELEGRAM_/, "Telegram infrastructure"],
  [/^AGENT_/, "harness authority/identity"],
  [/^COPY_SIGNALS_V2_/, "copy-signal v2 trust binding/creator key pin"],
  [/^VERSION_POLICY_/, "version-policy authority"],
  [/^LIVE_|^RAYDIUM_LIVE_ENABLED$|^PAPER_MODE_EXIT_LIVE$/, "live-trading enable"],
  [/^FORCE_UPDATE_/, "update authority"],
  [/^AUTO_UPDATE$|^UPDATE_/, "update infrastructure"],
  [/_URL$|_URLS$|_ENDPOINT$|_PATH$|_FILE$|_DIR$|_HOST$|_PORT$/, "URL or path infrastructure"],
  [/^PRISM_/, "Prism infrastructure"],
];

function errorText<T>(error: T): string {
  return error instanceof Error ? error.message : String(error);
}

function isJsonObject<T>(value: T): value is T & Readonly<Record<string, JsonValue>> {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function readString<T>(value: T): string | null {
  if (Object.prototype.toString.call(value) !== "[object String]") return null;
  // SAFETY: the String tag check establishes the runtime primitive type.
  return value as string;
}

function readNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  // SAFETY: the Number tag check establishes the runtime primitive type.
  const parsed = value as number;
  return Number.isFinite(parsed) ? parsed : null;
}

function isNodeKeyObject<T>(value: T): value is T & KeyObject {
  return Object.prototype.toString.call(value) === "[object KeyObject]";
}

function requireString<T>(value: T, field: string): string {
  const parsed = readString(value);
  if (parsed === null) throw new ConfigPackError("invalid_field", `${field} must be a string`);
  return parsed;
}

function requireRecordString(record: Readonly<Record<string, JsonValue>>, field: string): string {
  return requireString(record[field], field);
}

function optionalRecordString(
  record: Readonly<Record<string, JsonValue>>,
  field: string,
): string | undefined {
  const value = record[field];
  return value === undefined ? undefined : requireString(value, field);
}

function hasForbiddenControlChars(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code === 0 || code === 0x7f || (code < 0x20 && code !== 9 && code !== 10 && code !== 13)) {
      return true;
    }
  }
  return false;
}

function containsPrivateKeyMarker(value: string): boolean {
  return value.includes("PRIVATE KEY");
}

function parseEd25519PrivateKey(material: ConfigPackKeyMaterial): KeyObject {
  let key: KeyObject;
  try {
    key = isNodeKeyObject(material) ? material : createPrivateKey(material);
  } catch (error) {
    throw new ConfigPackError(
      "invalid_key",
      `unable to parse Ed25519 signing key: ${errorText(error)}`,
    );
  }
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") {
    throw new ConfigPackError("invalid_key", "signing key must be an Ed25519 private key");
  }
  return key;
}

function rawEd25519PublicKey(bytes: Buffer): KeyObject {
  const der = Buffer.concat([ED25519_SPKI_PREFIX, bytes]);
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

function ed25519PublicKeyFromText(text: string): KeyObject {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("empty public key");
  if (trimmed.includes("BEGIN PUBLIC KEY")) return createPublicKey(trimmed);
  if (HEX_PUBLIC_KEY_PATTERN.test(trimmed)) {
    return rawEd25519PublicKey(Buffer.from(trimmed, "hex"));
  }
  if (!BASE64_PUBLIC_KEY_PATTERN.test(trimmed)) {
    throw new Error("unrecognized public key encoding");
  }
  const decoded = Buffer.from(trimmed, "base64");
  if (decoded.length === 32) return rawEd25519PublicKey(decoded);
  return createPublicKey({ key: decoded, format: "der", type: "spki" });
}

function resolvePublicKeyMaterial(material: ConfigPackKeyMaterial): KeyObject {
  if (isNodeKeyObject(material)) {
    if (material.type !== "public") throw new Error("expected an Ed25519 public key");
    return material;
  }
  if (Buffer.isBuffer(material) && material.length === 32) {
    return rawEd25519PublicKey(material);
  }
  const text = readString(material);
  if (text !== null) return ed25519PublicKeyFromText(text);
  return createPublicKey(material);
}

// oxlint-disable-next-line complexity -- key-type guards for string/Buffer/KeyObject material.
function parseEd25519PublicKey(material: ConfigPackKeyMaterial): KeyObject {
  const text = readString(material);
  if (text !== null && containsPrivateKeyMarker(text)) {
    throw new ConfigPackError("invalid_key", "public key material must not contain a private key");
  }
  if (isNodeKeyObject(material) && material.type !== "public") {
    throw new ConfigPackError("invalid_key", "public key material must be a public key");
  }
  if (Buffer.isBuffer(material)) {
    if (containsPrivateKeyMarker(material.toString("utf8"))) {
      throw new ConfigPackError(
        "invalid_key",
        "public key material must not contain a private key",
      );
    }
    try {
      createPrivateKey(material);
      throw new ConfigPackError("invalid_key", "public key material must not be a private key");
    } catch (error) {
      if (error instanceof ConfigPackError) throw error;
      // Not a private key — continue with public-key parsing.
    }
  }
  let key: KeyObject;
  try {
    key = resolvePublicKeyMaterial(material);
  } catch (error) {
    throw new ConfigPackError(
      "invalid_key",
      `unable to parse Ed25519 public key: ${errorText(error)}`,
    );
  }
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") {
    throw new ConfigPackError("invalid_key", "creator public key must be an Ed25519 public key");
  }
  return key;
}

function publicKeyPem(key: KeyObject): string {
  return key.export({ type: "spki", format: "pem" }).toString();
}

function publicKeyFingerprint(key: KeyObject): Buffer {
  const der = key.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest();
}

function isValidIsoCalendarDate(raw: string): boolean {
  if (raw.length === 0 || raw.length > MAX_CREATED_AT_LENGTH) return false;
  const trimmed = raw.trim();
  const match = ISO_DATE_PREFIX.exec(trimmed);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_CREATED_AT_YEAR || year > MAX_CREATED_AT_YEAR) return false;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return false;
  // Validate the calendar triple independently of any timezone offset: a valid
  // ISO timestamp such as `2026-12-20T00:30:00+02:00` intentionally maps to the
  // previous UTC date while its local calendar date is 2026-12-20.
  const calendar = new Date(Date.UTC(year, month - 1, day));
  return (
    calendar.getUTCFullYear() === year &&
    calendar.getUTCMonth() + 1 === month &&
    calendar.getUTCDate() === day
  );
}

function parseBooleanish(value: string): boolean | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no" || normalized === "off") {
    return false;
  }
  return null;
}

function forbiddenProfileKeyReason(key: string): string | null {
  for (const [pattern, reason] of FORBIDDEN_PROFILE_KEY_RULES) {
    if (pattern.test(key)) return reason;
  }
  if (isSecretConfigKey(key) || isUrlConfigKey(key)) return "secret or URL-bearing key";
  // A RETIRED key (a lane or knob that no longer exists) is tolerated: a pack
  // signed while it was valid must still verify, so it stays in the canonical
  // profile and is dropped at install instead of reading as tampering.
  if (isRetiredConfigKey(key)) return null;
  if (!KNOWN_KEY_SET.has(key)) return "not a known strategy key";
  return null;
}

function looksLikePathOrEnvReference(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("/") || trimmed.startsWith("~") || trimmed.startsWith("$");
}

function normalizeAutonomousTokenMode(rawValue: string): string {
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === "off" || normalized === "shadow") return normalized;
  throw new ConfigPackError(
    "paper_only_violation",
    "config packs cannot enable live or canary autonomous trading/settlement (AUTONOMOUS_TOKEN_MODE must be off or shadow)",
  );
}

function validateProfileEntry(key: string, rawValue: string, forcePaper: boolean): string {
  if (key === "PAPER_TRADING") {
    if (forcePaper) return "true";
    if (parseBooleanish(rawValue) !== true) {
      throw new ConfigPackError(
        "paper_only_violation",
        "config packs cannot disable paper trading (PAPER_TRADING must be true); live trading requires an explicit local operator change",
      );
    }
    return "true";
  }
  if (key === "AUTONOMOUS_TOKEN_MODE") return normalizeAutonomousTokenMode(rawValue);
  const reason = forbiddenProfileKeyReason(key);
  if (reason !== null) {
    throw new ConfigPackError(
      "forbidden_key",
      `profile key ${key} is forbidden in a config pack (${reason})`,
    );
  }
  if (
    configValueContainsSecret(rawValue) ||
    rawValue.includes("://") ||
    looksLikePathOrEnvReference(rawValue)
  ) {
    throw new ConfigPackError(
      "forbidden_key",
      `profile key ${key} contains a URL, secret, or local path reference`,
    );
  }
  return rawValue;
}

function formatTomlScalar(value: string): string {
  if (/^(?:true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?)$/.test(value)) return value;
  const quoted = JSON.stringify(value);
  return quoted === undefined ? '""' : quoted;
}

function serializeProfileToml(values: ReadonlyMap<string, string>): string {
  const lines = [...values.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key} = ${formatTomlScalar(value)}`);
  return `${lines.join("\n")}\n`;
}

function sanitizeProfileToml(profileToml: string, forcePaper = false): SanitizedProfile {
  if (hasForbiddenControlChars(profileToml)) {
    throw new ConfigPackError("invalid_profile_toml", "profile TOML contains control characters");
  }
  const layer = parseConfigTomlText(profileToml);
  if (layer.parseError !== null) {
    throw new ConfigPackError("invalid_profile_toml", layer.parseError);
  }
  if (layer.warnings.length > 0) {
    throw new ConfigPackError("invalid_profile_toml", layer.warnings.join("; "));
  }
  if (layer.values.size === 0) {
    throw new ConfigPackError("empty_profile", "profile TOML contains no config keys");
  }
  const sorted = [...layer.values.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  const values = new Map<string, string>();
  for (const [key, value] of sorted) {
    values.set(key, validateProfileEntry(key, value, forcePaper));
  }
  return { values, canonicalToml: serializeProfileToml(values) };
}

function enforce(condition: boolean, code: ConfigPackErrorCode, reason: string): void {
  if (!condition) throw new ConfigPackError(code, reason);
}

function isBoundedPackText(value: string, maxLength: number): boolean {
  return value.length <= maxLength && !hasForbiddenControlChars(value);
}

function validatePackIdentity(fields: PackFields): void {
  enforce(PACK_ID_PATTERN.test(fields.packId), "invalid_field", "packId must be a lowercase slug");
  enforce(
    isValidVersion(fields.version),
    "invalid_version",
    "version must be a strict semver version",
  );
  enforce(fields.title.trim().length > 0, "invalid_field", "title must be non-empty bounded text");
  enforce(
    isBoundedPackText(fields.title, MAX_TITLE_LENGTH),
    "invalid_field",
    "title must be non-empty bounded text",
  );
  enforce(
    CREATOR_HANDLE_PATTERN.test(fields.creatorHandle),
    "invalid_field",
    "creatorHandle is not a valid handle",
  );
}

function validatePackCompatibility(fields: PackFields): void {
  parseEd25519PublicKey(fields.creatorPubkeyPem);
  enforce(
    isValidVersion(fields.minEngineVersion),
    "invalid_version",
    "minEngineVersion must be a strict semver version",
  );
  enforce(
    isValidIsoCalendarDate(fields.createdAt),
    "invalid_date",
    "createdAt must be a valid ISO calendar date",
  );
}

function validatePackCopy(fields: PackFields): void {
  if (fields.description !== undefined) {
    enforce(
      isBoundedPackText(fields.description, MAX_DESCRIPTION_LENGTH),
      "invalid_field",
      "description is too long or contains control characters",
    );
  }
  if (fields.changelog !== undefined) {
    enforce(
      isBoundedPackText(fields.changelog, MAX_CHANGELOG_LENGTH),
      "invalid_field",
      "changelog is too long or contains control characters",
    );
  }
}

function validatePackFields(fields: PackFields): ValidatedPack {
  enforce(
    fields.schemaVersion === CONFIG_PACK_SCHEMA_VERSION,
    "invalid_schema",
    "unsupported config pack schemaVersion (expected 1)",
  );
  validatePackIdentity(fields);
  validatePackCompatibility(fields);
  validatePackCopy(fields);
  const profile = sanitizeProfileToml(fields.profileToml);
  return { fields, values: profile.values, canonicalProfileToml: profile.canonicalToml };
}

function canonicalPackContent(fields: PackFields): string {
  const entries: Array<readonly [string, string | number]> = [];
  if (fields.changelog !== undefined) entries.push(["changelog", fields.changelog]);
  entries.push(
    ["createdAt", fields.createdAt],
    ["creatorHandle", fields.creatorHandle],
    ["creatorPubkeyPem", fields.creatorPubkeyPem],
  );
  if (fields.description !== undefined) entries.push(["description", fields.description]);
  entries.push(
    ["minEngineVersion", fields.minEngineVersion],
    ["packId", fields.packId],
    ["profileToml", fields.profileToml],
    ["schemaVersion", fields.schemaVersion],
    ["title", fields.title],
    ["version", fields.version],
  );
  return JSON.stringify(Object.fromEntries(entries));
}

function digestPackFields(fields: PackFields): string {
  return createHash("sha256").update(canonicalPackContent(fields)).digest("hex");
}

function packSigningPayload(digest: string): string {
  return `${CONFIG_PACK_SIGNING_DOMAIN}${digest}`;
}

function buildPackFields(input: ConfigPackInput, derivedPubkeyPem: string): PackFields {
  if (input.schemaVersion !== undefined && readNumber(input.schemaVersion) !== 1) {
    throw new ConfigPackError(
      "invalid_schema",
      `unsupported config pack schemaVersion (expected ${CONFIG_PACK_SCHEMA_VERSION})`,
    );
  }
  const fields: MutablePackFields = {
    schemaVersion: CONFIG_PACK_SCHEMA_VERSION,
    packId: requireString(input.packId, "packId"),
    version: requireString(input.version, "version"),
    title: requireString(input.title, "title"),
    creatorHandle: requireString(input.creatorHandle, "creatorHandle"),
    creatorPubkeyPem: derivedPubkeyPem,
    minEngineVersion: requireString(input.minEngineVersion, "minEngineVersion"),
    createdAt: requireString(input.createdAt, "createdAt"),
    profileToml: requireString(input.profileToml, "profileToml"),
  };
  if (input.description !== undefined) {
    fields.description = requireString(input.description, "description");
  }
  if (input.changelog !== undefined) {
    fields.changelog = requireString(input.changelog, "changelog");
  }
  return fields;
}

/**
 * Build and sign a schema-v1 config pack. The embedded `creatorPubkeyPem` is
 * always derived from `privateKey`; supplying a mismatched one fails closed.
 * Throws `ConfigPackError` on invalid metadata, forbidden profile keys, or
 * paper-first violations.
 */
export function buildConfigPack(
  input: ConfigPackInput,
  privateKey: ConfigPackKeyMaterial,
): ConfigPackV1 {
  const signingKey = parseEd25519PrivateKey(privateKey);
  const derivedPubkeyPem = publicKeyPem(createPublicKey(signingKey));
  if (input.creatorPubkeyPem !== undefined) {
    const suppliedPem = requireString(input.creatorPubkeyPem, "creatorPubkeyPem");
    const supplied = parseEd25519PublicKey(suppliedPem);
    const derived = parseEd25519PublicKey(derivedPubkeyPem);
    if (!publicKeyFingerprint(supplied).equals(publicKeyFingerprint(derived))) {
      throw new ConfigPackError(
        "invalid_key",
        "creatorPubkeyPem does not match the signing private key",
      );
    }
  }
  const fields = buildPackFields(input, derivedPubkeyPem);
  const validated = validatePackFields(fields);
  const finalFields: PackFields = {
    ...fields,
    profileToml: validated.canonicalProfileToml,
  };
  const sha256 = digestPackFields(finalFields);
  const signature = sign(
    null,
    Buffer.from(packSigningPayload(sha256), "utf8"),
    signingKey,
  ).toString("base64");
  const pack: MutablePack = {
    schemaVersion: finalFields.schemaVersion,
    packId: finalFields.packId,
    version: finalFields.version,
    title: finalFields.title,
    creatorHandle: finalFields.creatorHandle,
    creatorPubkeyPem: finalFields.creatorPubkeyPem,
    minEngineVersion: finalFields.minEngineVersion,
    createdAt: finalFields.createdAt,
    profileToml: finalFields.profileToml,
    sha256,
    signature,
  };
  if (finalFields.description !== undefined) pack.description = finalFields.description;
  if (finalFields.changelog !== undefined) pack.changelog = finalFields.changelog;
  return pack;
}

function readPackRecord<T>(
  rawPack: T,
):
  | { readonly ok: true; readonly record: Readonly<Record<string, JsonValue>> }
  | { readonly ok: false; readonly code: ConfigPackErrorCode; readonly reason: string } {
  const text = readString(rawPack);
  if (text !== null) {
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, code: "invalid_schema", reason: "config pack is not valid JSON" };
    }
    return isJsonObject(parsed)
      ? { ok: true, record: parsed }
      : { ok: false, code: "invalid_schema", reason: "config pack JSON must be an object" };
  }
  return isJsonObject(rawPack)
    ? { ok: true, record: rawPack }
    : { ok: false, code: "invalid_schema", reason: "config pack must be a JSON object or string" };
}

function extractPackRecord(record: Readonly<Record<string, JsonValue>>): ExtractedPackRecord {
  for (const key of Object.keys(record)) {
    if (!PACK_FIELD_NAMES.has(key)) {
      throw new ConfigPackError("invalid_schema", `unknown config pack field: ${key}`);
    }
  }
  if (readNumber(record.schemaVersion) !== CONFIG_PACK_SCHEMA_VERSION) {
    throw new ConfigPackError(
      "invalid_schema",
      `unsupported config pack schemaVersion (expected ${CONFIG_PACK_SCHEMA_VERSION})`,
    );
  }
  const fields: MutablePackFields = {
    schemaVersion: CONFIG_PACK_SCHEMA_VERSION,
    packId: requireRecordString(record, "packId"),
    version: requireRecordString(record, "version"),
    title: requireRecordString(record, "title"),
    creatorHandle: requireRecordString(record, "creatorHandle"),
    creatorPubkeyPem: requireRecordString(record, "creatorPubkeyPem"),
    minEngineVersion: requireRecordString(record, "minEngineVersion"),
    createdAt: requireRecordString(record, "createdAt"),
    profileToml: requireRecordString(record, "profileToml"),
  };
  const description = optionalRecordString(record, "description");
  if (description !== undefined) fields.description = description;
  const changelog = optionalRecordString(record, "changelog");
  if (changelog !== undefined) fields.changelog = changelog;
  return {
    fields,
    sha256: requireRecordString(record, "sha256"),
    signature: requireRecordString(record, "signature"),
  };
}

function decodeSignature(signature: string): Buffer | null {
  if (signature.length === 0 || !BASE64_SIGNATURE_PATTERN.test(signature)) return null;
  const bytes = Buffer.from(signature, "base64");
  return bytes.length === 64 ? bytes : null;
}

function packObjectFromFields(fields: PackFields, sha256: string, signature: string): ConfigPackV1 {
  const pack: MutablePack = {
    schemaVersion: fields.schemaVersion,
    packId: fields.packId,
    version: fields.version,
    title: fields.title,
    creatorHandle: fields.creatorHandle,
    creatorPubkeyPem: fields.creatorPubkeyPem,
    minEngineVersion: fields.minEngineVersion,
    createdAt: fields.createdAt,
    profileToml: fields.profileToml,
    sha256,
    signature,
  };
  if (fields.description !== undefined) pack.description = fields.description;
  if (fields.changelog !== undefined) pack.changelog = fields.changelog;
  return pack;
}

function verifySignature(digest: string, signature: string, publicKey: KeyObject): boolean {
  const signatureBytes = decodeSignature(signature);
  if (signatureBytes === null) return false;
  try {
    return verify(null, Buffer.from(packSigningPayload(digest), "utf8"), publicKey, signatureBytes);
  } catch {
    return false;
  }
}

function resolvePackVerificationKey(
  creatorPubkeyPem: string,
  trustedPubkeyPem: string | undefined,
): KeyObject {
  const verificationKey = parseEd25519PublicKey(creatorPubkeyPem);
  if (trustedPubkeyPem === undefined) return verificationKey;
  const trustedText = requireString(trustedPubkeyPem, "trustedPubkeyPem");
  const trustedKey = parseEd25519PublicKey(trustedText);
  if (!publicKeyFingerprint(trustedKey).equals(publicKeyFingerprint(verificationKey))) {
    throw new ConfigPackError(
      "untrusted_pubkey",
      "config pack creatorPubkeyPem does not match the trusted signing key",
    );
  }
  return trustedKey;
}

function assertEngineCompatible(currentVersionRaw: string, minEngineVersion: string): void {
  const currentVersion = requireString(currentVersionRaw, "currentEngineVersion");
  enforce(
    isValidVersion(currentVersion),
    "invalid_engine_version",
    "current engine version is not a strict semver version",
  );
  enforce(
    compareVersions(currentVersion, minEngineVersion) >= 0,
    "engine_version_incompatible",
    `config pack requires engine >= ${minEngineVersion} (current ${currentVersion})`,
  );
}

/**
 * Verify a raw config pack (JSON string or object). Never throws on untrusted
 * input; every failure returns `{ ok: false, code, reason }`.
 */
export function verifyConfigPack<T>(
  rawPack: T,
  options: VerifyConfigPackOptions,
): ConfigPackVerifyResult {
  try {
    const parsedRecord = readPackRecord(rawPack);
    if (!parsedRecord.ok) return parsedRecord;
    const extracted = extractPackRecord(parsedRecord.record);
    const validated = validatePackFields(extracted.fields);

    const digest = digestPackFields(extracted.fields);
    if (!SHA256_HEX_PATTERN.test(extracted.sha256) || extracted.sha256 !== digest) {
      return {
        ok: false,
        code: "digest_mismatch",
        reason: "config pack content does not match its sha256 digest",
      };
    }

    const verificationKey = resolvePackVerificationKey(
      validated.fields.creatorPubkeyPem,
      options.trustedPubkeyPem,
    );
    if (!verifySignature(digest, extracted.signature, verificationKey)) {
      return {
        ok: false,
        code: "signature_invalid",
        reason: "config pack Ed25519 signature is invalid",
      };
    }
    assertEngineCompatible(options.currentEngineVersion, validated.fields.minEngineVersion);

    return {
      ok: true,
      pack: packObjectFromFields(validated.fields, extracted.sha256, extracted.signature),
      parsedKeys: validated.values,
    };
  } catch (error) {
    if (error instanceof ConfigPackError) {
      return { ok: false, code: error.code, reason: error.message };
    }
    return { ok: false, code: "invalid_schema", reason: errorText(error) };
  }
}

/**
 * Emit the installed profile TOML for a config pack. Re-validates the strict
 * allowlist and ALWAYS forces `PAPER_TRADING = true` at the profile layer.
 */
export function preparePackInstallToml(pack: ConfigPackV1): string;
export function preparePackInstallToml(profileToml: string): string;
export function preparePackInstallToml(input: ConfigPackV1 | string): string {
  const direct = readString(input);
  let profileToml: string | null = direct;
  if (profileToml === null && isJsonObject(input)) {
    profileToml = readString(input.profileToml);
  }
  if (profileToml === null) {
    throw new ConfigPackError("invalid_field", "config pack profileToml must be a string");
  }
  const sanitized = sanitizeProfileToml(profileToml, true);
  const forced = new Map(sanitized.values);
  // Retired keys are dropped here (never applied), while the pack's canonical
  // profile keeps them so its signature still verifies.
  for (const key of forced.keys()) {
    if (isRetiredConfigKey(key)) forced.delete(key);
  }
  forced.set("PAPER_TRADING", "true");
  return serializeProfileToml(forced);
}

function parseProfileForDiff(profileToml: string, label: string): ReadonlyMap<string, string> {
  const layer = parseConfigTomlText(profileToml);
  if (layer.parseError !== null) {
    throw new ConfigPackError("invalid_profile_toml", `${label}: ${layer.parseError}`);
  }
  return layer.values;
}

/**
 * Pure deterministic diff preview between the operator's current profile and
 * a pack profile: `{ added, changed, removed }`, each sorted by key.
 */
export function diffConfigPack(
  currentProfileToml: string,
  packProfileToml: string,
): ConfigPackDiff {
  const current = parseProfileForDiff(currentProfileToml, "current profile");
  const pack = sanitizeProfileToml(packProfileToml).values;
  const added: Array<{ readonly key: string; readonly value: string }> = [];
  const changed: Array<{
    readonly key: string;
    readonly from: string;
    readonly to: string;
  }> = [];
  const removed: Array<{ readonly key: string; readonly value: string }> = [];
  const packKeys = [...pack.keys()].sort();
  for (const key of packKeys) {
    const next = pack.get(key);
    if (next === undefined) continue;
    const previous = current.get(key);
    if (previous === undefined) {
      added.push({ key, value: redactConfigValue(key, next) });
    } else if (previous !== next) {
      changed.push({
        key,
        from: redactConfigValue(key, previous),
        to: redactConfigValue(key, next),
      });
    }
  }
  const currentKeys = [...current.keys()].sort();
  for (const key of currentKeys) {
    if (!pack.has(key)) {
      const value = current.get(key);
      if (value !== undefined) removed.push({ key, value: redactConfigValue(key, value) });
    }
  }
  return { added, changed, removed };
}
