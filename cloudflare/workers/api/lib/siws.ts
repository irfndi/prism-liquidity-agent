/**
 * Pure SIWS (Sign-In With Solana / CAIP-122) primitives for the edge plane.
 *
 * Kept free of D1/Hono imports so the canonical message builder/parser and the
 * Ed25519 verifier can be unit-tested directly. Every failure path is
 * fail-closed: malformed base58, wrong byte lengths, malformed timestamps, and
 * unknown scopes are rejected instead of coerced.
 */

export const SIWS_VERSION = "1";
export const SOLANA_MAINNET_CHAIN_ID = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const SIWS_STATEMENT = "Sign in to Prism.";
export const SIWS_NONCE_TTL_SECONDS = 60;
export const SIWS_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const SIWS_DEVICE_TTL_SECONDS = 10 * 60;
export const SIWS_DEVICE_INTERVAL_SECONDS = 5;
export const SIWS_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const SIWS_MESSAGE_MAX_LENGTH = 8192;

export const SIWS_ALLOWED_SCOPES = [
  "telemetry:write",
  "alerts:write",
  "relay:agent",
  "relay:client",
  "signals:publish",
  "signals:subscribe",
] as const;

export type SiwsScope = (typeof SIWS_ALLOWED_SCOPES)[number];

export const DEFAULT_SIWS_SCOPES: ReadonlyArray<SiwsScope> = [...SIWS_ALLOWED_SCOPES];

const ALLOWED_SCOPE_SET: ReadonlySet<string> = new Set(SIWS_ALLOWED_SCOPES);

export function isAllowedScope(value: unknown): value is SiwsScope {
  return typeof value === "string" && ALLOWED_SCOPE_SET.has(value);
}

export interface ParsedScopesOk {
  readonly ok: true;
  readonly scopes: ReadonlyArray<SiwsScope>;
}

export interface ParsedScopesError {
  readonly ok: false;
  readonly error: string;
}

/**
 * Parse requested scopes from a JSON body value. Accepts an array of strings or
 * a comma-separated string; omitted falls back to the least-surprising default
 * (all allowed scopes, explicitly requested by the CLI on login). Unknown,
 * empty, non-string, or duplicate-collapsed-to-empty inputs fail closed.
 */
export function parseScopes(
  raw: unknown,
  options: { readonly allowDefault?: boolean } = {},
): ParsedScopesOk | ParsedScopesError {
  if (raw === undefined || raw === null) {
    if (options.allowDefault === false) {
      return { ok: false, error: "scopes are required" };
    }
    return { ok: true, scopes: [...DEFAULT_SIWS_SCOPES] };
  }
  let candidates: ReadonlyArray<unknown>;
  if (typeof raw === "string") {
    candidates = raw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  } else if (Array.isArray(raw)) {
    candidates = raw;
  } else {
    return { ok: false, error: "scopes must be an array of strings or a comma-separated string" };
  }
  if (candidates.length === 0 || candidates.length > 16) {
    return { ok: false, error: "scopes must contain 1-16 entries" };
  }
  const scopes: SiwsScope[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (typeof candidate !== "string") {
      return { ok: false, error: "scopes must contain only strings" };
    }
    const trimmed = candidate.trim();
    if (!isAllowedScope(trimmed)) {
      return {
        ok: false,
        error: `unknown scope '${trimmed}'. Allowed: ${SIWS_ALLOWED_SCOPES.join(", ")}`,
      };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      scopes.push(trimmed);
    }
  }
  if (scopes.length === 0) {
    return { ok: false, error: "scopes must contain at least one allowed scope" };
  }
  return { ok: true, scopes };
}

// ─── Base58 (Bitcoin alphabet, Solana-compatible) ────────────────────────────

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_INDEX = new Map<string, number>(
  Array.from(BASE58_ALPHABET, (char, index) => [char, index] as const),
);
const MAX_BASE58_INPUT_LENGTH = 512;

export function encodeBase58(bytes: Uint8Array): string {
  let leadingZeroes = 0;
  while (leadingZeroes < bytes.length && bytes[leadingZeroes] === 0) {
    leadingZeroes += 1;
  }
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  let encoded = "";
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = (BASE58_ALPHABET[remainder] ?? "") + encoded;
    value /= 58n;
  }
  return "1".repeat(leadingZeroes) + encoded;
}

export function decodeBase58(value: string): Uint8Array | null {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_BASE58_INPUT_LENGTH
  ) {
    return null;
  }
  let leadingZeroes = 0;
  while (leadingZeroes < value.length && value[leadingZeroes] === "1") {
    leadingZeroes += 1;
  }
  let accumulator = 0n;
  for (const char of value) {
    const digit = BASE58_INDEX.get(char);
    if (digit === undefined) return null;
    accumulator = accumulator * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (accumulator > 0n) {
    bytes.push(Number(accumulator & 0xffn));
    accumulator >>= 8n;
  }
  const decoded = new Uint8Array(leadingZeroes + bytes.length);
  for (let index = 0; index < bytes.length; index += 1) {
    decoded[leadingZeroes + index] = bytes[bytes.length - 1 - index] ?? 0;
  }
  return decoded;
}

/** Validates a base58-encoded 32-byte Solana public key (ed25519 address). */
export function isValidSolanaAddress(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) return false;
  const decoded = decodeBase58(value);
  return decoded !== null && decoded.length === 32;
}

export function decodeSolanaAddress(value: string): Uint8Array | null {
  if (!isValidSolanaAddress(value)) return null;
  const decoded = decodeBase58(value);
  return decoded !== null && decoded.length === 32 ? decoded : null;
}

export function decodeSignatureBase58(value: string): Uint8Array | null {
  if (typeof value !== "string" || value.length < 64 || value.length > 128) return null;
  const decoded = decodeBase58(value);
  return decoded !== null && decoded.length === 64 ? decoded : null;
}

// ─── Timestamps ──────────────────────────────────────────────────────────────

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export function parseIsoTimestamp(value: string): number | null {
  if (!ISO_TIMESTAMP_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// ─── Canonical CAIP-122 / SIWS message ───────────────────────────────────────

export interface SiwsMessageFields {
  readonly domain: string;
  readonly address: string;
  readonly statement?: string;
  readonly uri: string;
  readonly chainId: string;
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expirationTime?: string;
  readonly notBefore?: string;
  readonly requestId?: string;
  readonly resources?: ReadonlyArray<string>;
}

const DOMAIN_RE = /^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;
const CHAIN_ID_RE = /^solana:[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_STATEMENT_LENGTH = 1024;
const MAX_URI_LENGTH = 2048;
const MAX_RESOURCES = 32;

function isSingleLine(value: string): boolean {
  return value.length > 0 && !value.includes("\n") && !value.includes("\r");
}

export function isValidSiwsDomain(domain: string): boolean {
  return domain.length > 0 && domain.length <= 253 && DOMAIN_RE.test(domain);
}

export function isValidSiwsChainId(chainId: string): boolean {
  return CHAIN_ID_RE.test(chainId);
}

export function formatSiwsMessage(fields: SiwsMessageFields): string {
  if (!isValidSiwsDomain(fields.domain)) {
    throw new Error("Invalid SIWS domain");
  }
  if (!isValidSolanaAddress(fields.address)) {
    throw new Error("Invalid SIWS address");
  }
  if (!isSingleLine(fields.uri) || fields.uri.length > MAX_URI_LENGTH) {
    throw new Error("Invalid SIWS URI");
  }
  if (!isValidSiwsChainId(fields.chainId)) {
    throw new Error("Invalid SIWS chain ID");
  }
  if (!NONCE_RE.test(fields.nonce)) {
    throw new Error("Invalid SIWS nonce");
  }
  if (parseIsoTimestamp(fields.issuedAt) === null) {
    throw new Error("Invalid SIWS issuedAt timestamp");
  }
  if (fields.expirationTime !== undefined && parseIsoTimestamp(fields.expirationTime) === null) {
    throw new Error("Invalid SIWS expirationTime timestamp");
  }
  if (fields.notBefore !== undefined && parseIsoTimestamp(fields.notBefore) === null) {
    throw new Error("Invalid SIWS notBefore timestamp");
  }
  if (fields.statement !== undefined) {
    if (
      fields.statement.includes("\r") ||
      fields.statement.length > MAX_STATEMENT_LENGTH ||
      fields.statement.trim().length === 0
    ) {
      throw new Error("Invalid SIWS statement");
    }
  }
  if (fields.requestId !== undefined && !isSingleLine(fields.requestId)) {
    throw new Error("Invalid SIWS requestId");
  }
  if (fields.resources !== undefined) {
    if (fields.resources.length > MAX_RESOURCES) {
      throw new Error("Too many SIWS resources");
    }
    for (const resource of fields.resources) {
      if (!isSingleLine(resource) || resource.length > MAX_URI_LENGTH) {
        throw new Error("Invalid SIWS resource");
      }
    }
  }

  const lines: string[] = [
    `${fields.domain} wants you to sign in with your Solana account:`,
    fields.address,
    "",
  ];
  if (fields.statement !== undefined) {
    lines.push(fields.statement, "");
  }
  lines.push(
    `URI: ${fields.uri}`,
    `Version: ${SIWS_VERSION}`,
    `Chain ID: ${fields.chainId}`,
    `Nonce: ${fields.nonce}`,
    `Issued At: ${fields.issuedAt}`,
  );
  if (fields.expirationTime !== undefined) {
    lines.push(`Expiration Time: ${fields.expirationTime}`);
  }
  if (fields.notBefore !== undefined) {
    lines.push(`Not Before: ${fields.notBefore}`);
  }
  if (fields.requestId !== undefined) {
    lines.push(`Request ID: ${fields.requestId}`);
  }
  if (fields.resources !== undefined && fields.resources.length > 0) {
    lines.push("Resources:");
    for (const resource of fields.resources) {
      lines.push(`- ${resource}`);
    }
  }
  return lines.join("\n");
}

export type SiwsParseResult =
  | { readonly ok: true; readonly fields: SiwsMessageFields }
  | { readonly ok: false; readonly error: string };

interface FieldReadOk {
  readonly ok: true;
  readonly value: string;
  readonly next: number;
}

interface FieldReadError {
  readonly ok: false;
  readonly error: string;
}

function readRequiredField(
  lines: ReadonlyArray<string>,
  index: number,
  prefix: string,
): FieldReadOk | FieldReadError {
  const line = lines[index];
  if (line === undefined || !line.startsWith(prefix)) {
    return { ok: false, error: "invalid_message" };
  }
  const value = line.slice(prefix.length);
  if (value.length === 0 || value !== value.trim()) {
    return { ok: false, error: "invalid_message" };
  }
  return { ok: true, value, next: index + 1 };
}

function readOptionalField(
  lines: ReadonlyArray<string>,
  index: number,
  prefix: string,
): { readonly value: string | undefined; readonly next: number } {
  const line = lines[index];
  if (line === undefined || !line.startsWith(prefix)) {
    return { value: undefined, next: index };
  }
  const value = line.slice(prefix.length);
  if (value.length === 0 || value !== value.trim()) {
    return { value: "", next: index };
  }
  return { value, next: index + 1 };
}

function parseResources(
  lines: ReadonlyArray<string>,
  index: number,
): { readonly ok: true; readonly resources: string[]; readonly next: number } | FieldReadError {
  if (lines[index] !== "Resources:") {
    return { ok: true, resources: [], next: index };
  }
  const resources: string[] = [];
  let cursor = index + 1;
  while (cursor < lines.length) {
    const line = lines[cursor] ?? "";
    if (!line.startsWith("- ")) break;
    const resource = line.slice(2);
    if (!isSingleLine(resource) || resource.length > MAX_URI_LENGTH) {
      return { ok: false, error: "invalid_message" };
    }
    resources.push(resource);
    if (resources.length > MAX_RESOURCES) {
      return { ok: false, error: "invalid_message" };
    }
    cursor += 1;
  }
  if (resources.length === 0) return { ok: false, error: "invalid_message" };
  return { ok: true, resources, next: cursor };
}

export function parseSiwsMessage(message: string): SiwsParseResult {
  if (
    typeof message !== "string" ||
    message.length === 0 ||
    message.length > SIWS_MESSAGE_MAX_LENGTH ||
    message.includes("\r")
  ) {
    return { ok: false, error: "invalid_message" };
  }
  const lines = message.split("\n");
  if (lines.length < 8) return { ok: false, error: "invalid_message" };
  const headerMatch = /^(.+) wants you to sign in with your Solana account:$/.exec(lines[0] ?? "");
  if (headerMatch === null) return { ok: false, error: "invalid_message" };
  const domain = headerMatch[1] ?? "";
  if (!isValidSiwsDomain(domain)) return { ok: false, error: "invalid_domain" };
  const address = lines[1] ?? "";
  if (!isValidSolanaAddress(address)) return { ok: false, error: "invalid_address" };
  if (lines[2] !== "") return { ok: false, error: "invalid_message" };

  let cursor = 3;
  let statement: string | undefined;
  const firstFieldLine = lines[cursor] ?? "";
  if (firstFieldLine !== "" && !firstFieldLine.startsWith("URI: ")) {
    const statementStart = cursor;
    while (cursor < lines.length && lines[cursor] !== "") {
      cursor += 1;
    }
    if (cursor >= lines.length) return { ok: false, error: "invalid_message" };
    statement = lines.slice(statementStart, cursor).join("\n");
    if (statement.length === 0 || statement.length > MAX_STATEMENT_LENGTH) {
      return { ok: false, error: "invalid_message" };
    }
    cursor += 1;
  }

  const uri = readRequiredField(lines, cursor, "URI: ");
  if (!uri.ok) return uri;
  cursor = uri.next;
  if (uri.value.length > MAX_URI_LENGTH) return { ok: false, error: "invalid_message" };

  const version = readRequiredField(lines, cursor, "Version: ");
  if (!version.ok) return version;
  if (version.value !== SIWS_VERSION) return { ok: false, error: "unsupported_version" };
  cursor = version.next;

  const chainId = readRequiredField(lines, cursor, "Chain ID: ");
  if (!chainId.ok) return chainId;
  if (!isValidSiwsChainId(chainId.value)) return { ok: false, error: "invalid_chain_id" };
  cursor = chainId.next;

  const nonce = readRequiredField(lines, cursor, "Nonce: ");
  if (!nonce.ok) return nonce;
  if (!NONCE_RE.test(nonce.value)) return { ok: false, error: "invalid_nonce" };
  cursor = nonce.next;

  const issuedAt = readRequiredField(lines, cursor, "Issued At: ");
  if (!issuedAt.ok) return issuedAt;
  if (parseIsoTimestamp(issuedAt.value) === null) {
    return { ok: false, error: "invalid_issued_at" };
  }
  cursor = issuedAt.next;

  const expiration = readOptionalField(lines, cursor, "Expiration Time: ");
  if (expiration.value === "") return { ok: false, error: "invalid_message" };
  const expirationTime = expiration.value;
  if (expirationTime !== undefined && parseIsoTimestamp(expirationTime) === null) {
    return { ok: false, error: "invalid_expiration_time" };
  }
  cursor = expiration.next;

  const notBeforeField = readOptionalField(lines, cursor, "Not Before: ");
  if (notBeforeField.value === "") return { ok: false, error: "invalid_message" };
  const notBefore = notBeforeField.value;
  if (notBefore !== undefined && parseIsoTimestamp(notBefore) === null) {
    return { ok: false, error: "invalid_not_before" };
  }
  cursor = notBeforeField.next;

  const requestIdField = readOptionalField(lines, cursor, "Request ID: ");
  if (requestIdField.value === "") return { ok: false, error: "invalid_message" };
  const requestId = requestIdField.value;
  cursor = requestIdField.next;

  const resourcesResult = parseResources(lines, cursor);
  if (!resourcesResult.ok) return resourcesResult;
  cursor = resourcesResult.next;

  if (cursor !== lines.length) return { ok: false, error: "invalid_message" };

  return {
    ok: true,
    fields: {
      domain,
      address,
      ...(statement !== undefined ? { statement } : {}),
      uri: uri.value,
      chainId: chainId.value,
      nonce: nonce.value,
      issuedAt: issuedAt.value,
      ...(expirationTime !== undefined ? { expirationTime } : {}),
      ...(notBefore !== undefined ? { notBefore } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      ...(resourcesResult.resources.length > 0 ? { resources: resourcesResult.resources } : {}),
    },
  };
}

// ─── Native Web Crypto Ed25519 verification ──────────────────────────────────

export async function verifyEd25519Signature(
  publicKeyBase58: string,
  message: string,
  signatureBase58: string,
): Promise<boolean> {
  const publicKeyBytes = decodeSolanaAddress(publicKeyBase58);
  if (publicKeyBytes === null) return false;
  const signatureBytes = decodeSignatureBase58(signatureBase58);
  if (signatureBytes === null) return false;
  try {
    const keyBytes = new Uint8Array(publicKeyBytes);
    const signatureData = new Uint8Array(signatureBytes);
    const messageBytes = new Uint8Array(new TextEncoder().encode(message));
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify("Ed25519", key, signatureData, messageBytes);
  } catch {
    return false;
  }
}

// ─── Random material / hashing ───────────────────────────────────────────────

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function generateSessionId(): string {
  return `ses_${randomHex(16)}`;
}

export function generateSessionToken(sessionId: string): string {
  return `${sessionId}.${randomHex(32)}`;
}

export function generateDeviceCode(): string {
  return randomHex(32);
}

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generateUserCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let code = "";
  for (let index = 0; index < 8; index += 1) {
    const byte = bytes[index] ?? 0;
    code += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length] ?? "A";
    if (index === 3) code += "-";
  }
  return code;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(digest));
}
