/**
 * Local client for non-custodial Sign-In With Solana (SIWS / CAIP-122) and the
 * RFC 8628 device authorization flow (#896 Phase 2A).
 *
 * Local-first invariant: nothing here runs unless a caller explicitly invokes
 * an auth command, and every HTTP helper requires an explicit configured
 * `PRISM_API_URL` (zero hardcoded workers.dev defaults). Trading, exits,
 * claims and local alerts never depend on this module.
 *
 * Zero custody: SIWS signs with a dedicated Ed25519 identity keypair stored at
 * `~/.config/prism/identity-keypair.json` (mode 0600, atomic write). The
 * trading wallet key (`WALLET_PRIVATE_KEY`) is never read, imported, or signed
 * with here. Session bearer credentials live in
 * `~/.config/prism/auth-session.json` (mode 0600, atomic write).
 */

import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as nodeSign,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isSecureEndpointUrl } from "./endpoint-url.js";
import { getPrismUserConfigDir } from "./paths.js";

const SIWS_VERSION = "1";
export const SOLANA_MAINNET_CHAIN_ID = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const SIWS_STATEMENT = "Sign in to Prism.";
const IDENTITY_KEYPAIR_FILE = "identity-keypair.json";
const AUTH_SESSION_FILE = "auth-session.json";
const AUTH_REQUEST_TIMEOUT_MS = 10_000;

const SIWS_ALLOWED_SCOPES = [
  "telemetry:write",
  "alerts:write",
  "relay:agent",
  "signals:publish",
  "signals:subscribe",
] as const;

export type SiwsScope = (typeof SIWS_ALLOWED_SCOPES)[number];

export const DEFAULT_SIWS_SCOPES: ReadonlyArray<SiwsScope> = [...SIWS_ALLOWED_SCOPES];

const ALLOWED_SCOPE_SET: ReadonlySet<string> = new Set(SIWS_ALLOWED_SCOPES);
const scopeSchema = z.enum(SIWS_ALLOWED_SCOPES);

export class SiwsAuthError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = "SiwsAuthError";
    this.code = code;
    this.status = status;
  }
}

function isAllowedScope(value: string): value is SiwsScope {
  return ALLOWED_SCOPE_SET.has(value);
}

/**
 * Parse requested scopes from CLI input (comma-separated string or array).
 * Omitted defaults to all allowed scopes; unknown/empty values fail closed.
 */
function parseScopesInput(raw: string | ReadonlyArray<string> | undefined): SiwsScope[] {
  if (raw === undefined) return [...DEFAULT_SIWS_SCOPES];
  const parsedInput = z.union([z.string(), z.array(z.string())]).safeParse(raw);
  if (!parsedInput.success) {
    throw new SiwsAuthError("invalid_scope", "scopes must be a string or string array");
  }
  const parts = Array.isArray(parsedInput.data) ? parsedInput.data : parsedInput.data.split(",");
  const candidates = parts.map((part) => part.trim()).filter((part) => part.length > 0);
  if (candidates.length === 0 || candidates.length > 16) {
    throw new SiwsAuthError("invalid_scope", "scopes must contain 1-16 entries");
  }
  const scopes: SiwsScope[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!isAllowedScope(candidate)) {
      throw new SiwsAuthError(
        "invalid_scope",
        `Unknown scope '${candidate}'. Allowed: ${SIWS_ALLOWED_SCOPES.join(", ")}`,
      );
    }
    if (!seen.has(candidate)) {
      seen.add(candidate);
      scopes.push(candidate);
    }
  }
  if (scopes.length === 0) {
    throw new SiwsAuthError("invalid_scope", "scopes must contain at least one allowed scope");
  }
  return scopes;
}

// ─── Base58 / timestamps / canonical CAIP-122 message ────────────────────────

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_INDEX = new Map<string, number>(
  Array.from(BASE58_ALPHABET, (char, index) => [char, index] as const),
);

function encodeBase58(bytes: Uint8Array): string {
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

function decodeBase58(value: string): Uint8Array | null {
  if (value.length === 0 || value.length > 512) return null;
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

function isValidSolanaAddress(value: string): boolean {
  if (value.length < 32 || value.length > 44) return false;
  const decoded = decodeBase58(value);
  return decoded !== null && decoded.length === 32;
}

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function parseIsoTimestamp(value: string): number | null {
  if (!ISO_TIMESTAMP_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const isoTimestampSchema = z.string().refine((value) => parseIsoTimestamp(value) !== null);
const solanaAddressSchema = z.string().refine((value) => isValidSolanaAddress(value));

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

function isSingleLine(value: string): boolean {
  return value.length > 0 && !value.includes("\n") && !value.includes("\r");
}

function assertValidSiwsHeader(fields: SiwsMessageFields): void {
  if (fields.domain.length === 0 || fields.domain.length > 253 || !DOMAIN_RE.test(fields.domain)) {
    throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS domain");
  }
  if (!isValidSolanaAddress(fields.address)) {
    throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS address");
  }
  if (!isSingleLine(fields.uri) || fields.uri.length > 2048) {
    throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS URI");
  }
  if (!CHAIN_ID_RE.test(fields.chainId)) {
    throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS chain ID");
  }
  if (!NONCE_RE.test(fields.nonce)) {
    throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS nonce");
  }
}

function assertValidSiwsTimestamps(fields: SiwsMessageFields): void {
  if (parseIsoTimestamp(fields.issuedAt) === null) {
    throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS issuedAt timestamp");
  }
  if (fields.expirationTime !== undefined && parseIsoTimestamp(fields.expirationTime) === null) {
    throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS expirationTime timestamp");
  }
  if (fields.notBefore !== undefined && parseIsoTimestamp(fields.notBefore) === null) {
    throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS notBefore timestamp");
  }
}

function assertValidSiwsOptionalFields(fields: SiwsMessageFields): void {
  if (fields.statement !== undefined) {
    const invalidStatement =
      fields.statement.includes("\r") ||
      fields.statement.length > 1024 ||
      fields.statement.trim().length === 0;
    if (invalidStatement) {
      throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS statement");
    }
  }
  if (fields.requestId !== undefined && !isSingleLine(fields.requestId)) {
    throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS requestId");
  }
}

function assertValidSiwsResources(fields: SiwsMessageFields): void {
  if (fields.resources === undefined) return;
  if (fields.resources.length > 32) {
    throw new SiwsAuthError("invalid_siws_message", "Too many SIWS resources");
  }
  for (const resource of fields.resources) {
    if (!isSingleLine(resource) || resource.length > 2048) {
      throw new SiwsAuthError("invalid_siws_message", "Invalid SIWS resource");
    }
  }
}

/**
 * Canonical CAIP-122 / SIWS message formatter — byte-for-byte identical to the
 * edge verifier's `formatSiwsMessage` in cloudflare/workers/api/lib/siws.ts.
 */
export function formatSiwsMessage(fields: SiwsMessageFields): string {
  assertValidSiwsHeader(fields);
  assertValidSiwsTimestamps(fields);
  assertValidSiwsOptionalFields(fields);
  assertValidSiwsResources(fields);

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

// ─── Filesystem helpers (0600 atomic writes) ─────────────────────────────────

function configDirOf(configDir: string | undefined): string {
  return configDir ?? getPrismUserConfigDir();
}

function atomicWriteFile0600(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tempPath, content, { mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

// ─── Dedicated identity keypair ──────────────────────────────────────────────

export interface IdentityKeypair {
  readonly publicKey: string;
  readonly secretKey: string;
  readonly createdAt: string;
}

const identityKeypairFileSchema = z.object({
  version: z.literal(1),
  algorithm: z.literal("ed25519"),
  publicKey: solanaAddressSchema,
  secretKey: z.string().min(1),
  createdAt: isoTimestampSchema,
});

function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function base64UrlDecode(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    return new Uint8Array(Buffer.from(value, "base64url"));
  } catch {
    return null;
  }
}

function derivePublicKeyBase58FromSeed(
  secretKeyBase64Url: string,
  publicKeyBase58: string,
): string | null {
  const seed = base64UrlDecode(secretKeyBase64Url);
  if (seed === null || seed.length !== 32) return null;
  const publicKeyBytes = decodeBase58(publicKeyBase58);
  if (publicKeyBytes === null || publicKeyBytes.length !== 32) return null;
  try {
    const privateKey = createPrivateKey({
      key: {
        kty: "OKP",
        crv: "Ed25519",
        d: secretKeyBase64Url,
        x: base64UrlEncode(publicKeyBytes),
      },
      format: "jwk",
    });
    // SAFETY: Node returns a JWK object for Ed25519 keys; x is the base64url public key.
    const publicJwk = createPublicKey(privateKey).export({ format: "jwk" }) as {
      readonly x?: string;
    };
    if (publicJwk.x === undefined) return null;
    const raw = base64UrlDecode(publicJwk.x);
    if (raw === null || raw.length !== 32) return null;
    return encodeBase58(raw);
  } catch {
    return null;
  }
}

function identityKeypairPath(configDir: string | undefined): string {
  return path.join(configDirOf(configDir), IDENTITY_KEYPAIR_FILE);
}

function readIdentityKeypairFile(filePath: string): IdentityKeypair {
  let parsedJson: ReturnType<typeof JSON.parse>;
  try {
    parsedJson = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw new SiwsAuthError(
      "invalid_identity_keypair",
      `Identity keypair file is not valid JSON: ${filePath}`,
    );
  }
  const parsed = identityKeypairFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new SiwsAuthError(
      "invalid_identity_keypair",
      `Identity keypair file is invalid or corrupted: ${filePath}`,
    );
  }
  const data = parsed.data;
  const derived = derivePublicKeyBase58FromSeed(data.secretKey, data.publicKey);
  if (derived === null || derived !== data.publicKey) {
    throw new SiwsAuthError(
      "invalid_identity_keypair",
      `Identity keypair file is invalid or corrupted: ${filePath}`,
    );
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort permission tightening.
  }
  return {
    publicKey: data.publicKey,
    secretKey: data.secretKey,
    createdAt: data.createdAt,
  };
}

function createIdentityKeypairFile(filePath: string): IdentityKeypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  // SAFETY: Node exports Ed25519 JWKs with base64url d/x fields.
  const privateJwk = privateKey.export({ format: "jwk" }) as { readonly d?: string };
  // SAFETY: Node exports Ed25519 JWKs with base64url d/x fields.
  const publicJwk = publicKey.export({ format: "jwk" }) as { readonly x?: string };
  if (privateJwk.d === undefined || publicJwk.x === undefined) {
    throw new SiwsAuthError("keypair_generation_failed", "Unable to export Ed25519 keypair");
  }
  const rawPublic = base64UrlDecode(publicJwk.x);
  if (rawPublic === null || rawPublic.length !== 32) {
    throw new SiwsAuthError("keypair_generation_failed", "Unable to decode Ed25519 public key");
  }
  const keypair: IdentityKeypair = {
    publicKey: encodeBase58(rawPublic),
    secretKey: privateJwk.d,
    createdAt: new Date().toISOString(),
  };
  const stored = {
    version: 1,
    algorithm: "ed25519",
    publicKey: keypair.publicKey,
    secretKey: keypair.secretKey,
    createdAt: keypair.createdAt,
  };
  atomicWriteFile0600(filePath, `${JSON.stringify(stored, null, 2)}\n`);
  return keypair;
}

/**
 * Load the dedicated local SIWS identity keypair, generating it on first use.
 * Stored at `<config-dir>/identity-keypair.json` with mode 0600 via an atomic
 * temp-file rename. This is NEVER the trading wallet key.
 */
export function loadOrCreateIdentityKeypair(
  options: { readonly configDir?: string | undefined } = {},
): IdentityKeypair {
  const filePath = identityKeypairPath(options.configDir);
  if (existsSync(filePath)) return readIdentityKeypairFile(filePath);
  return createIdentityKeypairFile(filePath);
}

function signSiwsMessage(keypair: IdentityKeypair, message: string): string {
  const publicBytes = decodeBase58(keypair.publicKey);
  if (publicBytes === null || publicBytes.length !== 32) {
    throw new SiwsAuthError("invalid_identity_keypair", "Identity public key is invalid");
  }
  try {
    const privateKey = createPrivateKey({
      key: {
        kty: "OKP",
        crv: "Ed25519",
        d: keypair.secretKey,
        x: base64UrlEncode(publicBytes),
      },
      format: "jwk",
    });
    const signature = nodeSign(null, Buffer.from(message, "utf8"), privateKey);
    return encodeBase58(new Uint8Array(signature));
  } catch {
    throw new SiwsAuthError("signing_failed", "Unable to sign SIWS message with identity keypair");
  }
}

// ─── Scoped session credential store ─────────────────────────────────────────

export interface AuthSession {
  readonly sessionId: string;
  readonly token: string;
  readonly subjectPubkey: string;
  readonly scopes: ReadonlyArray<SiwsScope>;
  readonly expiresAt: string;
}

const storedAuthSessionSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  token: z.string().min(1),
  subjectPubkey: solanaAddressSchema,
  scopes: z.array(scopeSchema).min(1).max(16),
  expiresAt: isoTimestampSchema,
});

function authSessionPath(configDir: string | undefined): string {
  return path.join(configDirOf(configDir), AUTH_SESSION_FILE);
}

/** Persist the scoped session credential (mode 0600, atomic write). */
function saveAuthSession(
  session: AuthSession,
  options: { readonly configDir?: string | undefined } = {},
): void {
  const filePath = authSessionPath(options.configDir);
  atomicWriteFile0600(filePath, `${JSON.stringify({ version: 1, ...session }, null, 2)}\n`);
}

/** Load the locally stored scoped session, or null when absent/corrupt. */
export function loadAuthSession(
  options: { readonly configDir?: string | undefined } = {},
): AuthSession | null {
  const filePath = authSessionPath(options.configDir);
  if (!existsSync(filePath)) return null;
  let parsedJson: ReturnType<typeof JSON.parse>;
  try {
    parsedJson = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  const parsed = storedAuthSessionSchema.safeParse(parsedJson);
  if (!parsed.success) return null;
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort permission tightening.
  }
  const data = parsed.data;
  return {
    sessionId: data.sessionId,
    token: data.token,
    subjectPubkey: data.subjectPubkey,
    scopes: data.scopes,
    expiresAt: data.expiresAt,
  };
}

/** Remove the local session credential; returns true when a file was removed. */
export function clearAuthSession(
  options: { readonly configDir?: string | undefined } = {},
): boolean {
  const filePath = authSessionPath(options.configDir);
  if (!existsSync(filePath)) return false;
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

// ─── HTTP client helpers ─────────────────────────────────────────────────────

interface AuthApiOptions {
  readonly apiUrl?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

type AuthFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Resolve the explicit edge API base URL. Throws a clear error when
 * `PRISM_API_URL` (or `--api-url`) is unset or insecure — there is deliberately
 * no built-in workers.dev default.
 */
function resolveAuthApiBaseUrl(options: AuthApiOptions = {}): string {
  const env = options.env ?? process.env;
  const raw = (options.apiUrl ?? env.PRISM_API_URL ?? "").trim();
  if (raw.length === 0) {
    throw new SiwsAuthError(
      "api_url_unconfigured",
      "PRISM_API_URL is not configured. Set PRISM_API_URL or pass --api-url to use Prism edge auth (local trading works without it).",
    );
  }
  if (!isSecureEndpointUrl(raw)) {
    throw new SiwsAuthError(
      "insecure_api_url",
      `PRISM_API_URL must use https: (http is allowed only for localhost/127.0.0.1): ${raw}`,
    );
  }
  return raw.replace(/\/+$/, "");
}

const edgeErrorSchema = z.object({
  error: z.string().optional(),
  error_description: z.string().optional(),
  message: z.string().optional(),
});
type EdgeError = z.infer<typeof edgeErrorSchema>;

interface EdgeRequestOptions {
  method: "GET" | "POST" | "DELETE";
  bodyJson?: string;
  token?: string;
  fetchImpl?: AuthFetchLike;
}

function buildEdgeRequest(
  method: "GET" | "POST" | "DELETE",
  bodyJson: string | undefined,
  token: string | undefined,
  fetchImpl: AuthFetchLike | undefined,
): EdgeRequestOptions {
  const request: EdgeRequestOptions = { method };
  if (bodyJson !== undefined) request.bodyJson = bodyJson;
  if (token !== undefined) request.token = token;
  if (fetchImpl !== undefined) request.fetchImpl = fetchImpl;
  return request;
}

interface EdgeResponse<T> {
  readonly status: number;
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: EdgeError | null;
}

async function edgeRequest<T>(
  schema: z.ZodType<T>,
  baseUrl: string,
  route: string,
  options: EdgeRequestOptions,
): Promise<EdgeResponse<T>> {
  const headers = new Headers();
  if (options.bodyJson !== undefined) headers.set("Content-Type", "application/json");
  if (options.token !== undefined) headers.set("Authorization", `Bearer ${options.token}`);
  const init: RequestInit = {
    method: options.method,
    headers,
    signal: AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS),
  };
  if (options.bodyJson !== undefined) init.body = options.bodyJson;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}${route}`, init);
  } catch (error) {
    throw new SiwsAuthError(
      "network_error",
      `Prism edge auth request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsedJson = await response.json().catch(() => null);
  const dataResult = schema.safeParse(parsedJson);
  const errorResult = edgeErrorSchema.safeParse(parsedJson);
  return {
    status: response.status,
    ok: response.ok,
    data: dataResult.success ? dataResult.data : null,
    error: errorResult.success ? errorResult.data : null,
  };
}

function edgeFailure(
  code: string,
  response: { readonly status: number; readonly error: EdgeError | null },
): SiwsAuthError {
  const error = response.error;
  const detail =
    error?.error_description ?? error?.error ?? error?.message ?? `HTTP ${response.status}`;
  return new SiwsAuthError(
    code,
    `Prism edge auth failed (${response.status}): ${detail}`,
    response.status,
  );
}

const nonceResponseSchema = z.object({
  nonce: z.string().min(1),
  domain: z.string().min(1),
  uri: z.string().min(1),
  chainId: z.string().min(1),
  issuedAt: z.string().min(1),
  expiresAt: z.string().min(1),
});

const sessionResponseSchema = z.object({
  sessionId: z.string().min(1),
  token: z.string().min(1),
  subjectPubkey: solanaAddressSchema,
  scopes: z.array(scopeSchema).min(1),
  expiresAt: z.string().min(1),
});

export interface LoginWithSiwsOptions extends AuthApiOptions {
  readonly scopes?: string | ReadonlyArray<string> | undefined;
  readonly label?: string | undefined;
  readonly statement?: string | undefined;
  readonly keypair?: IdentityKeypair | undefined;
  readonly configDir?: string | undefined;
  readonly fetchImpl?: AuthFetchLike | undefined;
}

/**
 * Run the full SIWS login: fetch a single-use nonce, build/sign the canonical
 * CAIP-122 message with the dedicated identity keypair, verify on the edge,
 * and persist the returned scoped session credential (0600).
 */
export async function loginWithSiws(options: LoginWithSiwsOptions = {}): Promise<AuthSession> {
  const baseUrl = resolveAuthApiBaseUrl(options);
  const scopes = parseScopesInput(options.scopes);
  const keypair = options.keypair ?? loadOrCreateIdentityKeypair({ configDir: options.configDir });
  const nonceResponse = await edgeRequest(
    nonceResponseSchema,
    baseUrl,
    "/v1/auth/nonce",
    buildEdgeRequest("POST", "{}", undefined, options.fetchImpl),
  );
  if (!nonceResponse.ok || nonceResponse.data === null) {
    throw edgeFailure("nonce_failed", nonceResponse);
  }
  const nonce = nonceResponse.data;
  const message = formatSiwsMessage({
    domain: nonce.domain,
    address: keypair.publicKey,
    statement: options.statement ?? SIWS_STATEMENT,
    uri: nonce.uri,
    chainId: nonce.chainId,
    nonce: nonce.nonce,
    issuedAt: nonce.issuedAt,
    expirationTime: nonce.expiresAt,
  });
  const signature = signSiwsMessage(keypair, message);
  const verifyBody = JSON.stringify({
    message,
    signature,
    scopes,
    label: options.label ?? "siws-cli",
  });
  const verifyResponse = await edgeRequest(
    sessionResponseSchema,
    baseUrl,
    "/v1/auth/siws/verify",
    buildEdgeRequest("POST", verifyBody, undefined, options.fetchImpl),
  );
  if (!verifyResponse.ok || verifyResponse.data === null) {
    throw edgeFailure("siws_verify_failed", verifyResponse);
  }
  const session: AuthSession = {
    sessionId: verifyResponse.data.sessionId,
    token: verifyResponse.data.token,
    subjectPubkey: verifyResponse.data.subjectPubkey,
    scopes: verifyResponse.data.scopes,
    expiresAt: verifyResponse.data.expiresAt,
  };
  saveAuthSession(session, { configDir: options.configDir });
  return session;
}

export interface DeviceLoginStart {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete?: string | undefined;
  readonly expiresIn: number;
  readonly interval: number;
}

export interface StartDeviceLoginOptions extends AuthApiOptions {
  readonly scopes?: string | ReadonlyArray<string> | undefined;
  readonly fetchImpl?: AuthFetchLike | undefined;
}

const deviceStartResponseSchema = z.object({
  deviceCode: z.string().min(1),
  userCode: z.string().min(1),
  verificationUri: z.string().min(1),
  verificationUriComplete: z.string().optional(),
  expiresIn: z.number(),
  interval: z.number(),
});

export async function startDeviceLogin(
  options: StartDeviceLoginOptions = {},
): Promise<DeviceLoginStart> {
  const baseUrl = resolveAuthApiBaseUrl(options);
  const scopes = parseScopesInput(options.scopes);
  const response = await edgeRequest(
    deviceStartResponseSchema,
    baseUrl,
    "/v1/auth/device/start",
    buildEdgeRequest("POST", JSON.stringify({ scopes }), undefined, options.fetchImpl),
  );
  if (!response.ok || response.data === null) {
    throw edgeFailure("device_start_failed", response);
  }
  const data = response.data;
  return {
    deviceCode: data.deviceCode,
    userCode: data.userCode,
    verificationUri: data.verificationUri,
    verificationUriComplete: data.verificationUriComplete,
    expiresIn: data.expiresIn,
    interval: data.interval,
  };
}

export type DevicePollResult =
  | { readonly status: "pending" }
  | { readonly status: "slow_down" }
  | { readonly status: "denied" }
  | { readonly status: "expired" }
  | { readonly status: "approved"; readonly session: AuthSession }
  | { readonly status: "error"; readonly code: string; readonly message: string };

export interface PollDeviceLoginOptions extends AuthApiOptions {
  readonly deviceCode: string;
  readonly configDir?: string | undefined;
  readonly fetchImpl?: AuthFetchLike | undefined;
}

/**
 * Poll an RFC 8628 device authorization. On `approved`, the returned session
 * is persisted locally (0600) and returned; pending/denied/expired are
 * explicit non-throwing states for the CLI polling loop.
 */
export async function pollDeviceLogin(options: PollDeviceLoginOptions): Promise<DevicePollResult> {
  const baseUrl = resolveAuthApiBaseUrl(options);
  if (options.deviceCode.length === 0) {
    throw new SiwsAuthError("invalid_device_code", "deviceCode is required");
  }
  const response = await edgeRequest(
    sessionResponseSchema,
    baseUrl,
    "/v1/auth/device/poll",
    buildEdgeRequest(
      "POST",
      JSON.stringify({ deviceCode: options.deviceCode }),
      undefined,
      options.fetchImpl,
    ),
  );
  if (response.ok && response.data !== null) {
    const session: AuthSession = {
      sessionId: response.data.sessionId,
      token: response.data.token,
      subjectPubkey: response.data.subjectPubkey,
      scopes: response.data.scopes,
      expiresAt: response.data.expiresAt,
    };
    saveAuthSession(session, { configDir: options.configDir });
    return { status: "approved", session };
  }
  const code = response.error?.error;
  if (code === "authorization_pending") return { status: "pending" };
  if (code === "slow_down") return { status: "slow_down" };
  if (code === "access_denied") return { status: "denied" };
  if (code === "expired_token") return { status: "expired" };
  return {
    status: "error",
    code: code ?? "poll_failed",
    message: edgeErrorMessage(response.error, response.status),
  };
}

function edgeErrorMessage(error: EdgeError | null, status: number): string {
  if (error === null) return `HTTP ${status}`;
  if (error.error_description !== undefined && error.error_description.length > 0) {
    return error.error_description;
  }
  if (error.error !== undefined && error.error.length > 0) return error.error;
  if (error.message !== undefined && error.message.length > 0) return error.message;
  return `HTTP ${status}`;
}

export interface SessionClientOptions extends AuthApiOptions {
  readonly session?: AuthSession | undefined;
  readonly configDir?: string | undefined;
  readonly fetchImpl?: AuthFetchLike | undefined;
}

function requireLocalSession(options: SessionClientOptions): AuthSession {
  const session = options.session ?? loadAuthSession({ configDir: options.configDir });
  if (session === null) {
    throw new SiwsAuthError(
      "not_logged_in",
      "Not logged in. Run 'prism login --siws' or 'prism login --device' first.",
    );
  }
  return session;
}

export interface WhoamiResult {
  readonly sessionId: string;
  readonly subjectPubkey: string;
  readonly scopes: ReadonlyArray<SiwsScope>;
  readonly createdAt: string;
  readonly expiresAt: string;
}

const whoamiResponseSchema = z.object({
  sessionId: z.string().min(1),
  subjectPubkey: solanaAddressSchema,
  scopes: z.array(scopeSchema).min(1),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
});

export async function fetchWhoami(options: SessionClientOptions = {}): Promise<WhoamiResult> {
  const baseUrl = resolveAuthApiBaseUrl(options);
  const session = requireLocalSession(options);
  const response = await edgeRequest(
    whoamiResponseSchema,
    baseUrl,
    "/v1/auth/whoami",
    buildEdgeRequest("GET", undefined, session.token, options.fetchImpl),
  );
  if (!response.ok || response.data === null) {
    throw edgeFailure(response.status === 401 ? "unauthorized" : "whoami_failed", response);
  }
  return {
    sessionId: response.data.sessionId,
    subjectPubkey: response.data.subjectPubkey,
    scopes: response.data.scopes,
    createdAt: response.data.createdAt,
    expiresAt: response.data.expiresAt,
  };
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly label: string | null;
  readonly scopes: ReadonlyArray<SiwsScope>;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly lastUsedAt: string | null;
  readonly revokedAt: string | null;
  readonly active: boolean;
}

export interface ListSessionsResult {
  readonly sessions: ReadonlyArray<SessionSummary>;
}

const sessionSummarySchema = z.object({
  sessionId: z.string().min(1),
  label: z.string().nullable(),
  scopes: z.array(scopeSchema).min(1),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  active: z.boolean(),
});

const sessionsResponseSchema = z.object({
  sessions: z.array(sessionSummarySchema),
});

export async function listSessions(
  options: SessionClientOptions = {},
): Promise<ListSessionsResult> {
  const baseUrl = resolveAuthApiBaseUrl(options);
  const session = requireLocalSession(options);
  const response = await edgeRequest(
    sessionsResponseSchema,
    baseUrl,
    "/v1/auth/sessions",
    buildEdgeRequest("GET", undefined, session.token, options.fetchImpl),
  );
  if (!response.ok || response.data === null) {
    throw edgeFailure(response.status === 401 ? "unauthorized" : "sessions_failed", response);
  }
  return { sessions: response.data.sessions };
}

export interface RevokeSessionResult {
  readonly sessionId: string;
  readonly revokedAt: string;
}

const revokeResponseSchema = z.object({
  sessionId: z.string().min(1),
  revokedAt: z.string().min(1),
});

export async function revokeSession(
  sessionId: string,
  options: SessionClientOptions = {},
): Promise<RevokeSessionResult> {
  const baseUrl = resolveAuthApiBaseUrl(options);
  const session = requireLocalSession(options);
  if (sessionId.trim().length === 0) {
    throw new SiwsAuthError("invalid_session_id", "sessionId is required");
  }
  const response = await edgeRequest(
    revokeResponseSchema,
    baseUrl,
    `/v1/auth/sessions/${encodeURIComponent(sessionId.trim())}`,
    buildEdgeRequest("DELETE", undefined, session.token, options.fetchImpl),
  );
  if (!response.ok || response.data === null) {
    const code =
      response.status === 404
        ? "not_found"
        : response.status === 403
          ? "forbidden"
          : "revoke_failed";
    throw edgeFailure(code, response);
  }
  return {
    sessionId: response.data.sessionId,
    revokedAt: response.data.revokedAt,
  };
}
