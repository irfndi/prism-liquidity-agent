/**
 * End-to-end encryption primitives for the Prism agent relay (#896 Phase 2B).
 *
 * The edge relay only ever forwards opaque ciphertext. Everything that can
 * read or authorize a remote action lives here, locally:
 *
 *  - X25519 key agreement + HKDF-SHA256 derives a per-direction AES-256-GCM
 *    key for an envelope. The relay sees the envelope header (agent id,
 *    sender/recipient public keys, nonce) and a sealed body; it never sees
 *    plaintext and never holds a private key.
 *  - Pairing produces an X25519 bundle for the daemon and a response bundle
 *    for the operator, plus a symmetric SAS fingerprint both humans can
 *    compare. The pairing record is written atomically with mode 0600.
 *  - Remote commands are Ed25519-signed by the paired operator identity over
 *    the canonical `(action, target, nonce, issuedAtMs, expiresAtMs,
 *    daemonPubkey)` tuple, verified locally with the pinned operator key, a
 *    strict ≤5 minute TTL, and a per-nonce replay guard.
 *
 * Local-first invariant: nothing in this module performs network I/O or runs
 * unless a relay command is explicitly invoked. Trading and EXITs never import
 * this file's state.
 */

import { randomBytes } from "node:crypto";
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

const RELAY_PAIRING_VERSION = 1;
const RELAY_MAX_COMMAND_TTL_MS = 5 * 60 * 1000;
const RELAY_COMMAND_CLOCK_SKEW_MS = 30 * 1000;
/** Hard cap on one relay frame; the Durable Object enforces the same cap. */
export const RELAY_MAX_FRAME_BYTES = 64 * 1024;
/** A sealed envelope (base64 header + ciphertext) must fit one relay frame. */
const RELAY_MAX_ENVELOPE_BYTES = 64 * 1024;
const RELAY_MAX_BUNDLE_BYTES = 8 * 1024;
const RELAY_BUNDLE_PREFIX = "prism-relay-pair-v1:";
const PAIRING_FILE = "relay-pairing.json";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const ED25519_SIGNATURE_BYTES = 64;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TARGET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAS_PATTERN = /^(?:[A-F0-9]{4}-){3}[A-F0-9]{4}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class RelayCryptoError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RelayCryptoError";
    this.code = code;
  }
}

// ─── Types ───────────────────────────────────────────────────────────────────

type RelayKeyAlgorithm = "x25519" | "ed25519";

export interface RelayKeyPair {
  /** base64url raw 32-byte public key. */
  readonly publicKey: string;
  /** base64url raw 32-byte private key. NEVER log or print this value. */
  readonly privateKey: string;
}

export type RelayPairingRole = "daemon" | "operator";
type RelayPairingState = "pending" | "paired";

export interface RelayPairingRecord {
  readonly version: 1;
  readonly role: RelayPairingRole;
  readonly state: RelayPairingState;
  readonly agentId: string;
  readonly relayUrl: string | null;
  readonly daemonEncryptionPubkey: string;
  readonly clientEncryptionPubkey: string | null;
  readonly operatorSigningPubkey: string | null;
  readonly localEncryptionPubkey: string;
  readonly localEncryptionPrivateKey: string;
  readonly operatorSigningPrivateKey: string | null;
  readonly sas: string | null;
  readonly createdAtMs: number;
  readonly pairedAtMs: number | null;
}

export interface RelayPairingOffer {
  readonly version: 1;
  readonly kind: "offer";
  readonly agentId: string;
  readonly relayUrl: string | null;
  readonly daemonEncryptionPubkey: string;
  readonly offerFingerprint: string;
  readonly createdAtMs: number;
}

export interface RelayPairingResponse {
  readonly version: 1;
  readonly kind: "response";
  readonly agentId: string;
  readonly daemonEncryptionPubkey: string;
  readonly clientEncryptionPubkey: string;
  readonly operatorSigningPubkey: string;
  readonly sas: string;
  readonly createdAtMs: number;
}

export type RelayPairingBundle = RelayPairingOffer | RelayPairingResponse;

export interface RelayPairingSummary {
  readonly version: 1;
  readonly role: RelayPairingRole;
  readonly state: RelayPairingState;
  readonly agentId: string;
  readonly relayUrl: string | null;
  readonly sas: string | null;
  readonly daemonEncryptionPubkey: string;
  readonly clientEncryptionPubkey: string | null;
  readonly operatorSigningPubkey: string | null;
  readonly createdAtMs: number;
  readonly pairedAtMs: number | null;
}

export interface RelayEnvelope {
  readonly version: 1;
  readonly agentId: string;
  readonly sender: string;
  readonly recipient: string;
  readonly nonce: string;
  readonly ciphertext: string;
}

const RELAY_REMOTE_ACTIONS = ["approve", "reject", "close", "pause-enter", "resume"] as const;

export type RelayRemoteAction = (typeof RELAY_REMOTE_ACTIONS)[number];

export interface SignedRemoteCommand {
  readonly action: RelayRemoteAction;
  readonly target: string;
  readonly nonce: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly daemonPubkey: string;
  readonly operatorPubkey: string;
  readonly signature: string;
}

export interface VerifiedRemoteCommand {
  readonly action: RelayRemoteAction;
  readonly target: string;
  readonly nonce: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly daemonPubkey: string;
  readonly operatorPubkey: string;
}

interface RelayNonceGuard {
  has(nonce: string): boolean;
  add(nonce: string): void;
}

// ─── Encoding helpers ────────────────────────────────────────────────────────

function encodeBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function decodeBase64Url(
  value: string,
  expectedBytes: number,
  code: string,
  label: string,
): Uint8Array {
  if (!BASE64URL_PATTERN.test(value)) {
    throw new RelayCryptoError(code, `${label} is not valid base64url`);
  }
  const decoded = new Uint8Array(Buffer.from(value, "base64url"));
  if (decoded.length !== expectedBytes) {
    throw new RelayCryptoError(code, `${label} must be ${expectedBytes} bytes`);
  }
  return decoded;
}

function decodeKey(value: string, label: string): Uint8Array {
  return decodeBase64Url(value, KEY_BYTES, "invalid_key", label);
}

function assertKey(value: string, label: string): void {
  decodeKey(value, label);
}

function randomNonce(bytes: number): string {
  return encodeBase64Url(randomBytes(bytes));
}

function bytesOf(value: string | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value : encoder.encode(value);
}

/** Copy into an ArrayBuffer-backed view for Web Crypto's BufferSource types. */
function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

// ─── Web Crypto key helpers ──────────────────────────────────────────────────

function isKeyPair(value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair {
  return "privateKey" in value;
}

async function generateKeyPair(algorithm: RelayKeyAlgorithm): Promise<RelayKeyPair> {
  const generated =
    algorithm === "x25519"
      ? await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])
      : await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!isKeyPair(generated)) {
    throw new RelayCryptoError("keypair_generation_failed", "crypto.subtle returned no keypair");
  }
  const [privateJwk, publicJwk] = await Promise.all([
    crypto.subtle.exportKey("jwk", generated.privateKey),
    crypto.subtle.exportKey("jwk", generated.publicKey),
  ]);
  const privateKey = privateJwk.d;
  const publicKey = publicJwk.x;
  if (privateKey === undefined || publicKey === undefined) {
    throw new RelayCryptoError("keypair_generation_failed", "JWK export lacked raw key material");
  }
  assertKey(privateKey, "private key");
  assertKey(publicKey, "public key");
  return { publicKey, privateKey };
}

/** Generate a local relay keypair (X25519 for envelopes, Ed25519 for commands). */
async function generateRelayKeypair(algorithm: RelayKeyAlgorithm): Promise<RelayKeyPair> {
  return generateKeyPair(algorithm);
}

async function importX25519Private(keyPair: RelayKeyPair): Promise<CryptoKey> {
  assertKey(keyPair.publicKey, "X25519 public key");
  assertKey(keyPair.privateKey, "X25519 private key");
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: "OKP",
      crv: "X25519",
      d: keyPair.privateKey,
      x: keyPair.publicKey,
    },
    { name: "X25519" },
    false,
    ["deriveBits"],
  );
}

async function importX25519Public(publicKey: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    ownedBuffer(decodeKey(publicKey, "X25519 peer key")),
    { name: "X25519" },
    false,
    [],
  );
}

async function importEd25519Private(keyPair: RelayKeyPair): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: "OKP",
      crv: "Ed25519",
      d: keyPair.privateKey,
      x: keyPair.publicKey,
    },
    { name: "Ed25519" },
    false,
    ["sign"],
  );
}

async function importEd25519Public(publicKey: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    ownedBuffer(decodeKey(publicKey, "Ed25519 public key")),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
}

// ─── Pairing SAS + bundles ───────────────────────────────────────────────────

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Buffer.from(digest).toString("hex");
}

/**
 * Symmetric short authentication string: both sides sort the two public keys
 * before hashing, so daemon and operator derive the same display value.
 */
async function deriveSas(
  agentId: string,
  daemonEncryptionPubkey: string,
  clientEncryptionPubkey: string,
): Promise<string> {
  const ordered = [daemonEncryptionPubkey, clientEncryptionPubkey].sort();
  const digest = await sha256Hex(
    `prism-relay-sas-v1|${agentId}|${ordered[0] ?? ""}|${ordered[1] ?? ""}`,
  );
  return (digest.slice(0, 16).match(/.{4}/g) ?? []).join("-").toUpperCase();
}

async function offerFingerprint(agentId: string, daemonEncryptionPubkey: string): Promise<string> {
  const digest = await sha256Hex(`prism-relay-offer-v1|${agentId}|${daemonEncryptionPubkey}`);
  return digest.slice(0, 16).toUpperCase();
}

function pairingPath(configDir: string | undefined): string {
  return path.join(configDir ?? getPrismUserConfigDir(), PAIRING_FILE);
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

// ─── Pairing schemas ─────────────────────────────────────────────────────────

const keySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "must be a base64url 32-byte key");

const offerSchema = z
  .object({
    version: z.literal(RELAY_PAIRING_VERSION),
    kind: z.literal("offer"),
    agentId: z.string().regex(AGENT_ID_PATTERN),
    relayUrl: z.string().min(1).max(2048).nullable(),
    daemonEncryptionPubkey: keySchema,
    offerFingerprint: z.string().regex(/^[A-F0-9]{16}$/),
    createdAtMs: z.number().int().positive(),
  })
  .strict();

const responseSchema = z
  .object({
    version: z.literal(RELAY_PAIRING_VERSION),
    kind: z.literal("response"),
    agentId: z.string().regex(AGENT_ID_PATTERN),
    daemonEncryptionPubkey: keySchema,
    clientEncryptionPubkey: keySchema,
    operatorSigningPubkey: keySchema,
    sas: z.string().regex(SAS_PATTERN),
    createdAtMs: z.number().int().positive(),
  })
  .strict();

const pairingBundleSchema = z.union([offerSchema, responseSchema]);

const pairingRecordSchema = z
  .object({
    version: z.literal(RELAY_PAIRING_VERSION),
    role: z.enum(["daemon", "operator"]),
    state: z.enum(["pending", "paired"]),
    agentId: z.string().regex(AGENT_ID_PATTERN),
    relayUrl: z.string().min(1).max(2048).nullable(),
    daemonEncryptionPubkey: keySchema,
    clientEncryptionPubkey: keySchema.nullable(),
    operatorSigningPubkey: keySchema.nullable(),
    localEncryptionPubkey: keySchema,
    localEncryptionPrivateKey: keySchema,
    operatorSigningPrivateKey: keySchema.nullable(),
    sas: z.string().regex(SAS_PATTERN).nullable(),
    createdAtMs: z.number().int().positive(),
    pairedAtMs: z.number().int().positive().nullable(),
  })
  .strict();

function encodePairingBundle(bundle: RelayPairingBundle): string {
  return `${RELAY_BUNDLE_PREFIX}${encodeBase64Url(encoder.encode(JSON.stringify(bundle)))}`;
}

/** Parse a copied pairing bundle (prefixed base64url JSON), failing closed. */
function parsePairingBundle(value: string): RelayPairingBundle {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > RELAY_MAX_BUNDLE_BYTES) {
    throw new RelayCryptoError("invalid_pairing_bundle", "Pairing bundle is empty or too large");
  }
  let json: string;
  if (trimmed.startsWith(RELAY_BUNDLE_PREFIX)) {
    const encoded = trimmed.slice(RELAY_BUNDLE_PREFIX.length);
    if (!BASE64URL_PATTERN.test(encoded)) {
      throw new RelayCryptoError("invalid_pairing_bundle", "Pairing bundle is not base64url");
    }
    json = decoder.decode(Buffer.from(encoded, "base64url"));
  } else if (trimmed.startsWith("{")) {
    json = trimmed;
  } else {
    throw new RelayCryptoError(
      "invalid_pairing_bundle",
      `Pairing bundle must start with ${RELAY_BUNDLE_PREFIX}`,
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(json);
  } catch {
    throw new RelayCryptoError("invalid_pairing_bundle", "Pairing bundle is not valid JSON");
  }
  const parsed = pairingBundleSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new RelayCryptoError("invalid_pairing_bundle", "Pairing bundle has an invalid shape");
  }
  return parsed.data;
}

function serializePairingBundle(bundle: RelayPairingBundle): string {
  return encodePairingBundle(bundle);
}

function validatePairingKeys(record: RelayPairingRecord): void {
  assertKey(record.localEncryptionPubkey, "local encryption public key");
  assertKey(record.localEncryptionPrivateKey, "local encryption private key");
  assertKey(record.daemonEncryptionPubkey, "daemon encryption public key");
  if (record.role === "daemon") {
    if (record.localEncryptionPubkey !== record.daemonEncryptionPubkey) {
      throw new RelayCryptoError("invalid_pairing", "daemon local key does not match its bundle");
    }
    return;
  }
  if (record.clientEncryptionPubkey !== record.localEncryptionPubkey) {
    throw new RelayCryptoError("invalid_pairing", "local key does not match the pairing role");
  }
}

function validatePendingPairing(record: RelayPairingRecord): void {
  if (record.state !== "pending") return;
  if (record.role !== "daemon") {
    throw new RelayCryptoError("invalid_pairing", "only the daemon can hold a pending pairing");
  }
  if (
    record.clientEncryptionPubkey !== null ||
    record.operatorSigningPubkey !== null ||
    record.sas !== null ||
    record.pairedAtMs !== null
  ) {
    throw new RelayCryptoError("invalid_pairing", "pending pairing carries peer material");
  }
}

function validatePairedMaterial(record: RelayPairingRecord): void {
  if (record.state !== "paired") return;
  if (
    record.clientEncryptionPubkey === null ||
    record.operatorSigningPubkey === null ||
    record.sas === null ||
    record.pairedAtMs === null
  ) {
    throw new RelayCryptoError("invalid_pairing", "paired record is incomplete");
  }
  assertKey(record.clientEncryptionPubkey, "client encryption public key");
  assertKey(record.operatorSigningPubkey, "operator signing public key");
}

function validateSigningKeyRole(record: RelayPairingRecord): void {
  if (record.role === "operator") {
    if (record.operatorSigningPrivateKey === null) {
      throw new RelayCryptoError("invalid_pairing", "operator record lacks its signing key");
    }
    assertKey(record.operatorSigningPrivateKey, "operator signing private key");
    return;
  }
  if (record.operatorSigningPrivateKey !== null) {
    throw new RelayCryptoError("invalid_pairing", "daemon record must not hold a signing key");
  }
}

function validatePairingRecord(record: RelayPairingRecord): void {
  validatePairingKeys(record);
  validatePendingPairing(record);
  validatePairedMaterial(record);
  validateSigningKeyRole(record);
  if (record.relayUrl !== null && !isSecureEndpointUrl(record.relayUrl)) {
    throw new RelayCryptoError("invalid_pairing", "relay URL must be https or local http");
  }
}

function persistPairing(record: RelayPairingRecord, configDir: string | undefined): void {
  validatePairingRecord(record);
  atomicWriteFile0600(pairingPath(configDir), `${JSON.stringify(record, null, 2)}\n`);
}

function loadPairingFile(filePath: string): RelayPairingRecord | null {
  if (!existsSync(filePath)) return null;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  const parsed = pairingRecordSchema.safeParse(parsedJson);
  if (!parsed.success) return null;
  try {
    validatePairingRecord(parsed.data);
  } catch {
    return null;
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best-effort permission tightening.
  }
  return parsed.data;
}

/** Load the local relay pairing, or null when absent/corrupt. */
export function loadRelayPairing(
  options: { readonly configDir?: string | undefined } = {},
): RelayPairingRecord | null {
  return loadPairingFile(pairingPath(options.configDir));
}

/** Remove the local pairing record; returns true when a file was removed. */
export function clearRelayPairing(
  options: { readonly configDir?: string | undefined } = {},
): boolean {
  const filePath = pairingPath(options.configDir);
  if (!existsSync(filePath)) return false;
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Public-only view for `prism relay status`; never includes private keys. */
export function relayPairingSummary(record: RelayPairingRecord): RelayPairingSummary {
  return {
    version: 1,
    role: record.role,
    state: record.state,
    agentId: record.agentId,
    relayUrl: record.relayUrl,
    sas: record.sas,
    daemonEncryptionPubkey: record.daemonEncryptionPubkey,
    clientEncryptionPubkey: record.clientEncryptionPubkey,
    operatorSigningPubkey: record.operatorSigningPubkey,
    createdAtMs: record.createdAtMs,
    pairedAtMs: record.pairedAtMs,
  };
}

export interface CreatePairingOfferOptions {
  readonly agentId?: string | undefined;
  readonly relayUrl?: string | undefined;
  readonly configDir?: string | undefined;
}

function normalizeRelayUrl(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!isSecureEndpointUrl(trimmed)) {
    throw new RelayCryptoError("invalid_relay_url", "relay URL must use https (or localhost http)");
  }
  return trimmed;
}

/**
 * Create the daemon half of a pairing: an X25519 keypair, a copyable offer,
 * and a pending record persisted at 0600. Does not contact the relay.
 */
export async function createRelayPairingOffer(
  options: CreatePairingOfferOptions = {},
): Promise<{ readonly offer: RelayPairingOffer; readonly record: RelayPairingRecord }> {
  const agentId = (options.agentId ?? `agent-${randomBytes(8).toString("hex")}`).trim();
  if (!AGENT_ID_PATTERN.test(agentId)) {
    throw new RelayCryptoError("invalid_agent_id", "agentId must be 1-128 safe characters");
  }
  const relayUrl = normalizeRelayUrl(options.relayUrl);
  const keys = await generateRelayKeypair("x25519");
  const createdAtMs = Date.now();
  const offer: RelayPairingOffer = {
    version: RELAY_PAIRING_VERSION,
    kind: "offer",
    agentId,
    relayUrl,
    daemonEncryptionPubkey: keys.publicKey,
    offerFingerprint: await offerFingerprint(agentId, keys.publicKey),
    createdAtMs,
  };
  const record: RelayPairingRecord = {
    version: RELAY_PAIRING_VERSION,
    role: "daemon",
    state: "pending",
    agentId,
    relayUrl,
    daemonEncryptionPubkey: keys.publicKey,
    clientEncryptionPubkey: null,
    operatorSigningPubkey: null,
    localEncryptionPubkey: keys.publicKey,
    localEncryptionPrivateKey: keys.privateKey,
    operatorSigningPrivateKey: null,
    sas: null,
    createdAtMs,
    pairedAtMs: null,
  };
  persistPairing(record, options.configDir);
  return { offer, record };
}

export interface CreatePairingResponseOptions {
  readonly offer: string;
  readonly configDir?: string | undefined;
}

/**
 * Operator half of pairing: accept a daemon offer, generate the operator
 * X25519 + Ed25519 identities, persist the paired operator record, and return
 * the response bundle the daemon consumes.
 */
export async function createRelayPairingResponse(
  options: CreatePairingResponseOptions,
): Promise<{ readonly response: RelayPairingResponse; readonly record: RelayPairingRecord }> {
  const parsed = parsePairingBundle(options.offer);
  if (parsed.kind !== "offer") {
    throw new RelayCryptoError("invalid_pairing_bundle", "expected a daemon pairing offer");
  }
  assertKey(parsed.daemonEncryptionPubkey, "daemon encryption public key");
  const encryptionKeys = await generateRelayKeypair("x25519");
  const signingKeys = await generateRelayKeypair("ed25519");
  const sas = await deriveSas(
    parsed.agentId,
    parsed.daemonEncryptionPubkey,
    encryptionKeys.publicKey,
  );
  const createdAtMs = Date.now();
  const response: RelayPairingResponse = {
    version: RELAY_PAIRING_VERSION,
    kind: "response",
    agentId: parsed.agentId,
    daemonEncryptionPubkey: parsed.daemonEncryptionPubkey,
    clientEncryptionPubkey: encryptionKeys.publicKey,
    operatorSigningPubkey: signingKeys.publicKey,
    sas,
    createdAtMs,
  };
  const record: RelayPairingRecord = {
    version: RELAY_PAIRING_VERSION,
    role: "operator",
    state: "paired",
    agentId: parsed.agentId,
    relayUrl: parsed.relayUrl,
    daemonEncryptionPubkey: parsed.daemonEncryptionPubkey,
    clientEncryptionPubkey: encryptionKeys.publicKey,
    operatorSigningPubkey: signingKeys.publicKey,
    localEncryptionPubkey: encryptionKeys.publicKey,
    localEncryptionPrivateKey: encryptionKeys.privateKey,
    operatorSigningPrivateKey: signingKeys.privateKey,
    sas,
    createdAtMs,
    pairedAtMs: createdAtMs,
  };
  persistPairing(record, options.configDir);
  return { response, record };
}

export interface CompletePairingOptions {
  readonly response: string;
  readonly configDir?: string | undefined;
}

/**
 * Daemon half completion: verify the operator response binds this daemon key
 * and the same agent id, derive the SAS locally, and persist the paired record.
 */
export async function completeRelayPairing(
  options: CompletePairingOptions,
): Promise<RelayPairingRecord> {
  const current = loadRelayPairing({ configDir: options.configDir });
  if (current === null) {
    throw new RelayCryptoError("pairing_not_found", "no local daemon pairing offer exists");
  }
  if (current.role !== "daemon" || current.state !== "pending") {
    throw new RelayCryptoError("already_paired", "local pairing is not a pending daemon offer");
  }
  const parsed = parsePairingBundle(options.response);
  if (parsed.kind !== "response") {
    throw new RelayCryptoError("invalid_pairing_bundle", "expected an operator pairing response");
  }
  if (parsed.agentId !== current.agentId) {
    throw new RelayCryptoError("pairing_mismatch", "operator response is for a different agent");
  }
  if (parsed.daemonEncryptionPubkey !== current.daemonEncryptionPubkey) {
    throw new RelayCryptoError(
      "pairing_mismatch",
      "operator response binds a different daemon key",
    );
  }
  assertKey(parsed.clientEncryptionPubkey, "client encryption public key");
  assertKey(parsed.operatorSigningPubkey, "operator signing public key");
  const sas = await deriveSas(
    current.agentId,
    current.daemonEncryptionPubkey,
    parsed.clientEncryptionPubkey,
  );
  if (sas !== parsed.sas) {
    throw new RelayCryptoError("pairing_mismatch", "operator SAS fingerprint does not match");
  }
  const pairedAtMs = Date.now();
  const record: RelayPairingRecord = {
    ...current,
    state: "paired",
    clientEncryptionPubkey: parsed.clientEncryptionPubkey,
    operatorSigningPubkey: parsed.operatorSigningPubkey,
    sas,
    pairedAtMs,
  };
  persistPairing(record, options.configDir);
  return record;
}

// ─── E2EE envelopes ──────────────────────────────────────────────────────────

const envelopeSchema = z
  .object({
    version: z.literal(1),
    agentId: z.string().regex(AGENT_ID_PATTERN),
    sender: keySchema,
    recipient: keySchema,
    nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
    ciphertext: z.string().min(1),
  })
  .strict();

/** Parse one relay frame (JSON text) into a typed envelope, failing closed. */
export function parseRelayEnvelope(value: string): RelayEnvelope {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(value);
  } catch {
    throw new RelayCryptoError("invalid_envelope", "relay frame is not valid JSON");
  }
  const parsed = envelopeSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new RelayCryptoError("invalid_envelope", "relay envelope has an invalid shape");
  }
  return parsed.data;
}

function envelopeHeader(envelope: RelayEnvelope): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      version: envelope.version,
      agentId: envelope.agentId,
      sender: envelope.sender,
      recipient: envelope.recipient,
      nonce: envelope.nonce,
    }),
  );
}

function additionalData(envelope: RelayEnvelope, aad: string | undefined): Uint8Array {
  const header = envelopeHeader(envelope);
  if (aad === undefined || aad.length === 0) return header;
  const context = encoder.encode(aad);
  const combined = new Uint8Array(header.length + 1 + context.length);
  combined.set(header, 0);
  combined[header.length] = 0x0a;
  combined.set(context, header.length + 1);
  return combined;
}

async function deriveEnvelopeKey(
  localKeys: RelayKeyPair,
  peerPublicKey: string,
  agentId: string,
  sender: string,
  recipient: string,
): Promise<CryptoKey> {
  const shared = await crypto.subtle.deriveBits(
    { name: "X25519", public: await importX25519Public(peerPublicKey) },
    await importX25519Private(localKeys),
    256,
  );
  const hkdfKey = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const salt = encoder.encode(`prism-relay-salt-v1|${agentId}`);
  const info = encoder.encode(`prism-relay-e2ee-v1|${sender}|${recipient}`);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export interface EncryptRelayEnvelopeOptions {
  readonly agentId: string;
  readonly senderKeys: RelayKeyPair;
  readonly recipientPublicKey: string;
  readonly plaintext: string | Uint8Array;
  /** Optional application context bound into the GCM tag (never secret). */
  readonly aad?: string | undefined;
}

/** Seal one plaintext frame for the paired peer. */
export async function encryptRelayEnvelope(
  options: EncryptRelayEnvelopeOptions,
): Promise<RelayEnvelope> {
  if (!AGENT_ID_PATTERN.test(options.agentId)) {
    throw new RelayCryptoError("invalid_agent_id", "agentId must be 1-128 safe characters");
  }
  assertKey(options.senderKeys.publicKey, "sender public key");
  assertKey(options.recipientPublicKey, "recipient public key");
  const plaintext = bytesOf(options.plaintext);
  if (plaintext.length === 0) {
    throw new RelayCryptoError("invalid_plaintext", "plaintext frame must not be empty");
  }
  if (plaintext.length > RELAY_MAX_FRAME_BYTES) {
    throw new RelayCryptoError("envelope_too_large", "plaintext exceeds the relay frame cap");
  }
  const nonceBytes = randomBytes(NONCE_BYTES);
  const envelope: RelayEnvelope = {
    version: 1,
    agentId: options.agentId,
    sender: options.senderKeys.publicKey,
    recipient: options.recipientPublicKey,
    nonce: encodeBase64Url(nonceBytes),
    ciphertext: "",
  };
  const key = await deriveEnvelopeKey(
    options.senderKeys,
    options.recipientPublicKey,
    options.agentId,
    envelope.sender,
    envelope.recipient,
  );
  const sealed = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: ownedBuffer(nonceBytes),
      additionalData: ownedBuffer(additionalData(envelope, options.aad)),
      tagLength: 128,
    },
    key,
    ownedBuffer(plaintext),
  );
  const sealedEnvelope: RelayEnvelope = {
    ...envelope,
    ciphertext: encodeBase64Url(new Uint8Array(sealed)),
  };
  if (encoder.encode(JSON.stringify(sealedEnvelope)).length > RELAY_MAX_ENVELOPE_BYTES) {
    throw new RelayCryptoError("envelope_too_large", "sealed envelope exceeds the relay frame cap");
  }
  return sealedEnvelope;
}

export interface DecryptRelayEnvelopeOptions {
  readonly agentId: string;
  readonly recipientKeys: RelayKeyPair;
  readonly envelope: RelayEnvelope;
  /** Pinned peer key; when set a different envelope sender is rejected. */
  readonly expectedSenderPublicKey?: string | undefined;
  readonly aad?: string | undefined;
}

function validateEnvelopeForDecrypt(options: DecryptRelayEnvelopeOptions): RelayEnvelope {
  const parsed = envelopeSchema.safeParse(options.envelope);
  if (!parsed.success) {
    throw new RelayCryptoError("invalid_envelope", "relay envelope has an invalid shape");
  }
  const envelope = parsed.data;
  if (!BASE64URL_PATTERN.test(envelope.ciphertext)) {
    throw new RelayCryptoError("invalid_envelope", "ciphertext is not base64url");
  }
  if (encoder.encode(JSON.stringify(envelope)).length > RELAY_MAX_ENVELOPE_BYTES) {
    throw new RelayCryptoError("envelope_too_large", "relay envelope exceeds the frame cap");
  }
  if (envelope.agentId !== options.agentId) {
    throw new RelayCryptoError("wrong_agent", "relay envelope belongs to another agent");
  }
  assertKey(options.recipientKeys.publicKey, "recipient public key");
  assertKey(options.recipientKeys.privateKey, "recipient private key");
  if (envelope.recipient !== options.recipientKeys.publicKey) {
    throw new RelayCryptoError(
      "recipient_key_mismatch",
      "envelope is sealed for another recipient",
    );
  }
  if (
    options.expectedSenderPublicKey !== undefined &&
    envelope.sender !== options.expectedSenderPublicKey
  ) {
    throw new RelayCryptoError("peer_key_mismatch", "envelope sender is not the paired peer");
  }
  return envelope;
}

function decodeEnvelopeBytes(envelope: RelayEnvelope) {
  const nonce = decodeBase64Url(envelope.nonce, NONCE_BYTES, "invalid_envelope", "nonce");
  const ciphertext = new Uint8Array(Buffer.from(envelope.ciphertext, "base64url"));
  if (ciphertext.length < GCM_TAG_BYTES + 1) {
    throw new RelayCryptoError("invalid_envelope", "ciphertext is truncated");
  }
  return { nonce, ciphertext };
}

/** Open one relay frame; every authentication failure throws. */
export async function decryptRelayEnvelope(
  options: DecryptRelayEnvelopeOptions,
): Promise<Uint8Array> {
  const envelope = validateEnvelopeForDecrypt(options);
  const { nonce, ciphertext } = decodeEnvelopeBytes(envelope);
  let key: CryptoKey;
  try {
    key = await deriveEnvelopeKey(
      options.recipientKeys,
      envelope.sender,
      envelope.agentId,
      envelope.sender,
      envelope.recipient,
    );
  } catch {
    throw new RelayCryptoError("peer_key_mismatch", "envelope sender key is unusable");
  }
  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: ownedBuffer(nonce),
        additionalData: ownedBuffer(additionalData(envelope, options.aad)),
        tagLength: 128,
      },
      key,
      ownedBuffer(ciphertext),
    );
    return new Uint8Array(plaintext);
  } catch {
    throw new RelayCryptoError(
      "decrypt_failed",
      "relay envelope failed authentication (tampered ciphertext, wrong AAD, or wrong peer key)",
    );
  }
}

// ─── Operator-signed remote commands ─────────────────────────────────────────

const remoteActionSchema = z.enum(RELAY_REMOTE_ACTIONS);
const targetSchema = z.string().regex(TARGET_PATTERN);
const commandPayloadSchema = z
  .object({
    action: remoteActionSchema,
    target: targetSchema,
    nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    issuedAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().positive(),
    daemonPubkey: keySchema,
  })
  .strict();
const signedCommandSchema = commandPayloadSchema
  .extend({
    operatorPubkey: keySchema,
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  })
  .strict();

type CommandPayload = z.infer<typeof commandPayloadSchema>;

function commandMessage(payload: CommandPayload): Uint8Array {
  return encoder.encode(
    [
      "prism-relay-command-v1",
      payload.action,
      payload.target,
      payload.nonce,
      String(payload.issuedAtMs),
      String(payload.expiresAtMs),
      payload.daemonPubkey,
    ].join("\n"),
  );
}

function assertCommandWindow(payload: CommandPayload, nowMs: number | undefined): void {
  const ttl = payload.expiresAtMs - payload.issuedAtMs;
  if (ttl <= 0) {
    throw new RelayCryptoError("invalid_command", "expiresAtMs must be after issuedAtMs");
  }
  if (ttl > RELAY_MAX_COMMAND_TTL_MS) {
    throw new RelayCryptoError(
      "command_ttl_too_long",
      `remote command TTL exceeds ${RELAY_MAX_COMMAND_TTL_MS} ms`,
    );
  }
  if (nowMs === undefined) return;
  if (payload.issuedAtMs > nowMs + RELAY_COMMAND_CLOCK_SKEW_MS) {
    throw new RelayCryptoError("command_not_yet_valid", "remote command was issued in the future");
  }
  if (payload.expiresAtMs <= nowMs) {
    throw new RelayCryptoError("command_expired", "remote command has expired");
  }
}

function checkTargetForAction(action: RelayRemoteAction, target: string): void {
  if (!TARGET_PATTERN.test(target)) {
    throw new RelayCryptoError("invalid_command", "command target is invalid");
  }
  if ((action === "approve" || action === "reject") && target.length > 128) {
    throw new RelayCryptoError("invalid_command", "proposal target is too long");
  }
}

const defaultSeenNonces = new Map<string, number>();

function pruneDefaultNonces(nowMs: number): void {
  if (defaultSeenNonces.size < 4096) return;
  for (const [nonce, expiryMs] of defaultSeenNonces) {
    if (expiryMs <= nowMs) defaultSeenNonces.delete(nonce);
  }
}

function rememberNonce(
  nonce: string,
  expiresAtMs: number,
  guard: RelayNonceGuard | undefined,
  nowMs: number,
): void {
  if (guard !== undefined) {
    if (guard.has(nonce)) {
      throw new RelayCryptoError("replay_detected", "remote command nonce was already used");
    }
    guard.add(nonce);
    return;
  }
  pruneDefaultNonces(nowMs);
  if (defaultSeenNonces.has(nonce)) {
    throw new RelayCryptoError("replay_detected", "remote command nonce was already used");
  }
  defaultSeenNonces.set(nonce, expiresAtMs);
}

export interface SignRemoteCommandOptions {
  readonly action: RelayRemoteAction;
  readonly target: string;
  readonly daemonPubkey: string;
  readonly operatorKeys: RelayKeyPair;
  readonly nonce?: string | undefined;
  readonly issuedAtMs?: number | undefined;
  readonly expiresAtMs?: number | undefined;
  readonly ttlMs?: number | undefined;
}

/**
 * Sign one remote action with the paired operator Ed25519 identity. The signed
 * tuple binds the daemon public key, the action target, and a short expiry.
 */
export async function signRemoteCommand(
  options: SignRemoteCommandOptions,
): Promise<SignedRemoteCommand> {
  assertKey(options.daemonPubkey, "daemon public key");
  assertKey(options.operatorKeys.publicKey, "operator signing public key");
  checkTargetForAction(options.action, options.target);
  const issuedAtMs = options.issuedAtMs ?? Date.now();
  const ttlMs = options.ttlMs ?? 60_000;
  const expiresAtMs = options.expiresAtMs ?? issuedAtMs + ttlMs;
  const nonce = options.nonce ?? randomNonce(24);
  const payload: CommandPayload = {
    action: options.action,
    target: options.target,
    nonce,
    issuedAtMs,
    expiresAtMs,
    daemonPubkey: options.daemonPubkey,
  };
  const parsed = commandPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new RelayCryptoError("invalid_command", "remote command payload is invalid");
  }
  assertCommandWindow(parsed.data, undefined);
  const signature = await crypto.subtle.sign(
    { name: "Ed25519" },
    await importEd25519Private(options.operatorKeys),
    ownedBuffer(commandMessage(parsed.data)),
  );
  return {
    ...parsed.data,
    operatorPubkey: options.operatorKeys.publicKey,
    signature: encodeBase64Url(new Uint8Array(signature)),
  };
}

export interface VerifyRemoteCommandOptions {
  /** JSON text of the signed command, as received over E2EE. */
  readonly command: string;
  readonly operatorSigningPubkey: string;
  readonly daemonPubkey: string;
  readonly nowMs?: number | undefined;
  /** Injectable replay guard; defaults to a bounded process-local store. */
  readonly seenNonces?: RelayNonceGuard | undefined;
}

/**
 * Verify a remote action locally. Checks the pinned operator key, the daemon
 * binding, the ≤5 minute window, the Ed25519 signature, and nonce replay.
 */
export async function verifyRemoteCommand(
  options: VerifyRemoteCommandOptions,
): Promise<VerifiedRemoteCommand> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(options.command);
  } catch {
    throw new RelayCryptoError("invalid_command", "remote command is not valid JSON");
  }
  const parsed = signedCommandSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new RelayCryptoError("invalid_command", "remote command has an invalid shape");
  }
  const command = parsed.data;
  assertKey(options.operatorSigningPubkey, "pinned operator signing public key");
  assertKey(options.daemonPubkey, "local daemon public key");
  if (command.operatorPubkey !== options.operatorSigningPubkey) {
    throw new RelayCryptoError("operator_key_mismatch", "command was signed by another operator");
  }
  if (command.daemonPubkey !== options.daemonPubkey) {
    throw new RelayCryptoError("daemon_key_mismatch", "command targets a different daemon");
  }
  checkTargetForAction(command.action, command.target);
  const nowMs = options.nowMs ?? Date.now();
  assertCommandWindow(command, nowMs);
  const signature = decodeBase64Url(
    command.signature,
    ED25519_SIGNATURE_BYTES,
    "invalid_signature",
    "signature",
  );
  const valid = await crypto.subtle.verify(
    { name: "Ed25519" },
    await importEd25519Public(command.operatorPubkey),
    ownedBuffer(signature),
    ownedBuffer(commandMessage(command)),
  );
  if (!valid) {
    throw new RelayCryptoError("invalid_signature", "remote command signature is invalid");
  }
  rememberNonce(command.nonce, command.expiresAtMs, options.seenNonces, nowMs);
  return {
    action: command.action,
    target: command.target,
    nonce: command.nonce,
    issuedAtMs: command.issuedAtMs,
    expiresAtMs: command.expiresAtMs,
    daemonPubkey: command.daemonPubkey,
    operatorPubkey: command.operatorPubkey,
  };
}

/** Bundle serializer used by the CLI; private keys never enter a bundle. */
export function formatPairingBundle(bundle: RelayPairingBundle): string {
  return serializePairingBundle(bundle);
}
