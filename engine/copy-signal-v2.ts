/**
 * Copy-signal v2 signed wire envelope (marketplace Mode B, local foundation).
 *
 * Wire shape: schema-v2 JSON envelope signed with the creator's Ed25519 key
 * over a deterministic canonical payload (sorted keys + versioned domain
 * separator `prism-copy-signal-v2:`). Verification rejects malformed fields,
 * bad signatures, expired signals, future-skewed observation timestamps, and
 * replayed/out-of-order `seq` values.
 *
 * Follower sovereignty (`compileFollowerCopySignalV2`): a verified signal is
 * only advisory input. `weight` is a fraction of the follower's own local cap
 * (never USD) and can only scale the follower's cap DOWN; creator EXIT maps to
 * a confidence-1 EXIT hint; the follower's local EXIT always wins; and any
 * feed outage, staleness, or failed verification fails OPEN (`action: null`)
 * so the local engine keeps running unimpeded. Raw (unverified) envelopes
 * require both `publicKeyPem` and a finite `nowMs`; pre-verified verdicts are
 * accepted but still expiry-checked when `nowMs` is supplied.
 */
// oxlint-disable anti-slop/no-shape-in-symbol-names -- copy-signal v2 wire contract fixes the
// optional `shape` field name (spot/curve/bidask/auto, issue #500).
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import {
  copySignalFollowerActionKernel,
  type CopySignalKernelDeps,
} from "./blood-copy-signal-kernels.js";
import type { JsonValue } from "./types.js";

export const COPY_SIGNAL_V2_SCHEMA_VERSION = 2 as const;

export type CopySignalV2KeyMaterial = string | Buffer | KeyObject;
type CopySignalV2Action = "ENTER" | "HOLD" | "REBALANCE" | "EXIT";
export type CopySignalV2Distribution = "spot" | "curve" | "bidask" | "auto";

export interface CopySignalV2Range {
  readonly lowerBinId: number;
  readonly upperBinId: number;
}

export interface CopySignalV2Payload {
  readonly schemaVersion: typeof COPY_SIGNAL_V2_SCHEMA_VERSION;
  readonly feedId: string;
  readonly seq: number;
  readonly creatorHandle: string;
  readonly creatorWallet: string;
  readonly poolAddress: string;
  readonly action: CopySignalV2Action;
  readonly confidence: number;
  readonly range?: CopySignalV2Range;
  readonly shape?: CopySignalV2Distribution;
  readonly weight?: number;
  readonly observedAt: number;
  readonly expiresAt: number;
}

export interface CopySignalV2Envelope extends CopySignalV2Payload {
  readonly signature: string;
}

export type CopySignalV2ErrorCode =
  | "invalid_json"
  | "invalid_schema"
  | "invalid_field"
  | "invalid_pubkey"
  | "invalid_options"
  | "signature_invalid"
  | "expired"
  | "future_observed_at"
  | "replay_or_out_of_order"
  | "feed_mismatch";

interface CopySignalV2Failure {
  readonly ok: false;
  readonly code: CopySignalV2ErrorCode;
  readonly reason: string;
}

export type CopySignalV2Verdict =
  | { readonly ok: true; readonly envelope: CopySignalV2Envelope }
  | CopySignalV2Failure;

export interface VerifyCopySignalV2Options {
  readonly nowMs: number;
  readonly publicKeyPem: CopySignalV2KeyMaterial;
  readonly maxFutureSkewMs?: number | undefined;
  readonly replayGuard?: CopySignalReplayGuard | undefined;
  readonly lastSeenSeq?: number | undefined;
  readonly expectedFeedId?: string | undefined;
}

export type FollowerCopySignalV2Input =
  | CopySignalV2Envelope
  | CopySignalV2Verdict
  | null
  | undefined;

export interface FollowerCopySignalV2Context {
  readonly localMaxEntrySizeUsd?: number;
  readonly localCapUsd?: number;
  readonly maxEntrySizeUsd?: number;
  readonly localExit?: boolean;
  readonly nowMs?: number;
  readonly feedHealthy?: boolean;
  readonly publicKeyPem?: CopySignalV2KeyMaterial;
  readonly maxFutureSkewMs?: number;
}

export interface FollowerCopySignalV2Candidate {
  readonly action: CopySignalV2Action | null;
  readonly confidence: number;
  readonly poolAddress: string | null;
  readonly effectiveCapUsd: number;
  readonly maxEntrySizeUsd: number;
  readonly weight: number;
  readonly range?: CopySignalV2Range;
  readonly shape?: CopySignalV2Distribution;
  readonly localExitSovereign: boolean;
  readonly reason: string;
}

type MutableCandidate = {
  -readonly [K in keyof FollowerCopySignalV2Candidate]: FollowerCopySignalV2Candidate[K];
};

type MutableSignalPayload = { -readonly [K in keyof CopySignalV2Payload]: CopySignalV2Payload[K] };

const COPY_SIGNAL_V2_SIGNING_DOMAIN = "prism-copy-signal-v2:";
export const DEFAULT_COPY_SIGNAL_V2_MAX_FUTURE_SKEW_MS = 60_000;
const MAX_DATE_MS = 8.64e15;
const BASE58_KEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const FEED_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;
const CREATOR_HANDLE_PATTERN = /^@?[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const BASE64_SIGNATURE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const HEX_PUBLIC_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const ACTION_VALUES: ReadonlySet<string> = new Set(["ENTER", "HOLD", "REBALANCE", "EXIT"]);
const DISTRIBUTION_VALUES: ReadonlySet<string> = new Set(["spot", "curve", "bidask", "auto"]);
const SIGNAL_FIELD_NAMES: ReadonlySet<string> = new Set([
  "schemaVersion",
  "feedId",
  "seq",
  "creatorHandle",
  "creatorWallet",
  "poolAddress",
  "action",
  "confidence",
  "range",
  "shape",
  "weight",
  "observedAt",
  "expiresAt",
]);
const RANGE_FIELD_NAMES: ReadonlySet<string> = new Set(["lowerBinId", "upperBinId"]);

interface ParsedSignalPayload {
  readonly payload: CopySignalV2Payload;
  readonly signature: string | null;
}

type PayloadParseResult =
  | { readonly ok: true; readonly parsed: ParsedSignalPayload }
  | CopySignalV2Failure;

interface TextFields {
  readonly feedId: string;
  readonly creatorHandle: string;
  readonly creatorWallet: string;
  readonly poolAddress: string;
  readonly action: CopySignalV2Action;
}

interface NumericFields {
  readonly seq: number;
  readonly confidence: number;
  readonly observedAt: number;
  readonly expiresAt: number;
}

interface ResolvedVerifyOptions {
  readonly nowMs: number;
  readonly publicKey: KeyObject;
  readonly maxFutureSkewMs: number;
}

type Resolution<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: CopySignalV2ErrorCode; readonly reason: string };

type EnvelopeResolution =
  | { readonly ok: true; readonly envelope: CopySignalV2Envelope }
  | { readonly ok: false; readonly reason: string };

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

function readBoolean<T>(value: T): boolean | null {
  if (Object.prototype.toString.call(value) !== "[object Boolean]") return null;
  // SAFETY: the Boolean tag check establishes the runtime primitive type.
  return value as boolean;
}

function isNodeKeyObject<T>(value: T): value is T & KeyObject {
  return Object.prototype.toString.call(value) === "[object KeyObject]";
}

function parseEd25519PrivateKey(material: CopySignalV2KeyMaterial): KeyObject {
  const key = isNodeKeyObject(material) ? material : createPrivateKey(material);
  if (key.type !== "private" || key.asymmetricKeyType !== "ed25519") {
    throw new Error("copy-signal v2 signing key must be an Ed25519 private key");
  }
  return key;
}

// oxlint-disable-next-line complexity -- reject private key material across string/Buffer/KeyObject inputs.
function resolveEd25519PublicKey(material: CopySignalV2KeyMaterial): KeyObject | null {
  if (isNodeKeyObject(material)) {
    return material.type === "public" && material.asymmetricKeyType === "ed25519" ? material : null;
  }
  const text = readString(material);
  if (text !== null) {
    if (text.trim().length === 0 || text.includes("PRIVATE KEY")) return null;
  } else if (Buffer.isBuffer(material)) {
    if (material.toString("utf8").includes("PRIVATE KEY")) return null;
  }
  try {
    // Never derive a public key from private key material presented in a
    // public-key slot: if the material parses as a private key, reject it.
    try {
      createPrivateKey(material);
      return null;
    } catch {
      // Not a private key; continue with public-key parsing.
    }
    const parsed = createPublicKey(material);
    return parsed.type === "public" && parsed.asymmetricKeyType === "ed25519" ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeEd25519PublicKeyPem(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.includes("PRIVATE KEY")) return null;
  try {
    let key: KeyObject;
    if (trimmed.includes("BEGIN PUBLIC KEY")) {
      key = createPublicKey(trimmed);
    } else if (HEX_PUBLIC_KEY_PATTERN.test(trimmed)) {
      key = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(trimmed, "hex")]),
        format: "der",
        type: "spki",
      });
    } else if (BASE64_PUBLIC_KEY_PATTERN.test(trimmed)) {
      const decoded = Buffer.from(trimmed, "base64");
      key = createPublicKey({
        key: decoded.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, decoded]) : decoded,
        format: "der",
        type: "spki",
      });
    } else {
      return null;
    }
    if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") return null;
    return key.export({ type: "spki", format: "pem" }).toString();
  } catch {
    return null;
  }
}

export type CopySignalV2PublicKeyListResult =
  | { readonly ok: true; readonly publicKeys: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string };

/**
 * Parse the env/config pinned creator/feed Ed25519 public key list. Entries
 * are comma-separated; each accepts an SPKI PEM (literal `\n` escapes allowed
 * in single-line env values), a raw 32-byte key as 64-char hex or base64, or
 * base64 SPKI DER. Keys are normalized to deduped SPKI PEM strings.
 */
export function parseCopySignalV2PublicKeyList(raw: string): CopySignalV2PublicKeyListResult {
  const text = readString(raw);
  if (text === null) return { ok: false, reason: "pinned public key list must be a string" };
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: true, publicKeys: [] };
  const entries = trimmed.replace(/\\n/g, "\n").split(",");
  const publicKeys: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const candidate = entry.trim();
    if (candidate.length === 0) continue;
    const pem = normalizeEd25519PublicKeyPem(candidate);
    if (pem === null) {
      return { ok: false, reason: `entry ${index + 1} is not a valid Ed25519 public key` };
    }
    if (!seen.has(pem)) {
      seen.add(pem);
      publicKeys.push(pem);
    }
  }
  if (publicKeys.length === 0) {
    return { ok: false, reason: "pinned public key list contains no keys" };
  }
  return { ok: true, publicKeys };
}

function decodeSignature(signature: string): Buffer | null {
  if (signature.length === 0 || !BASE64_SIGNATURE_PATTERN.test(signature)) return null;
  const bytes = Buffer.from(signature, "base64");
  return bytes.length === 64 ? bytes : null;
}

function fail(code: CopySignalV2ErrorCode, reason: string): CopySignalV2Failure {
  return { ok: false, code, reason };
}

function unknownFieldReason(
  record: Readonly<Record<string, JsonValue>>,
  allowSignature: boolean,
): string | null {
  for (const key of Object.keys(record)) {
    if (SIGNAL_FIELD_NAMES.has(key)) continue;
    if (allowSignature && key === "signature") continue;
    return `unknown copy-signal v2 field: ${key}`;
  }
  return null;
}

function matchPatternText<T>(value: T, pattern: RegExp): string | null {
  const text = readString(value);
  return text !== null && pattern.test(text) ? text : null;
}

function parseTextFields(record: Readonly<Record<string, JsonValue>>): Resolution<TextFields> {
  const feedId = matchPatternText(record.feedId, FEED_ID_PATTERN);
  if (feedId === null) {
    return fail("invalid_field", "feedId must be a bounded non-empty identifier");
  }
  const creatorHandle = matchPatternText(record.creatorHandle, CREATOR_HANDLE_PATTERN);
  if (creatorHandle === null) {
    return fail("invalid_field", "creatorHandle is not a valid handle");
  }
  const creatorWallet = matchPatternText(record.creatorWallet, BASE58_KEY_PATTERN);
  if (creatorWallet === null) {
    return fail("invalid_field", "creatorWallet must be a Solana base58 public key");
  }
  const poolAddress = matchPatternText(record.poolAddress, BASE58_KEY_PATTERN);
  if (poolAddress === null) {
    return fail("invalid_field", "poolAddress must be a Solana base58 public key");
  }
  const action = readString(record.action);
  if (action === null) {
    return fail("invalid_field", "action must be ENTER, HOLD, REBALANCE, or EXIT");
  }
  if (!ACTION_VALUES.has(action)) {
    return fail("invalid_field", "action must be ENTER, HOLD, REBALANCE, or EXIT");
  }
  // SAFETY: ACTION_VALUES membership check above establishes the action union.
  const typedAction = action as CopySignalV2Action;
  return {
    ok: true,
    value: { feedId, creatorHandle, creatorWallet, poolAddress, action: typedAction },
  };
}

function parseSeqAndConfidence(
  record: Readonly<Record<string, JsonValue>>,
): Resolution<{ readonly seq: number; readonly confidence: number }> {
  const seq = readNumber(record.seq);
  if (seq === null || !Number.isSafeInteger(seq) || seq < 0) {
    return fail("invalid_field", "seq must be a non-negative safe integer");
  }
  const confidence = readNumber(record.confidence);
  if (confidence === null || confidence < 0 || confidence > 1) {
    return fail("invalid_field", "confidence must be a finite number in [0, 1]");
  }
  return { ok: true, value: { seq, confidence } };
}

function parseObservedAndExpires(
  record: Readonly<Record<string, JsonValue>>,
): Resolution<{ readonly observedAt: number; readonly expiresAt: number }> {
  const observedAt = readNumber(record.observedAt);
  if (
    observedAt === null ||
    !Number.isSafeInteger(observedAt) ||
    observedAt <= 0 ||
    Math.abs(observedAt) > MAX_DATE_MS
  ) {
    return fail("invalid_field", "observedAt must be a valid epoch-ms timestamp");
  }
  const expiresAt = readNumber(record.expiresAt);
  if (
    expiresAt === null ||
    !Number.isSafeInteger(expiresAt) ||
    Math.abs(expiresAt) > MAX_DATE_MS ||
    expiresAt <= observedAt
  ) {
    return fail("invalid_field", "expiresAt must be a finite epoch-ms timestamp after observedAt");
  }
  return { ok: true, value: { observedAt, expiresAt } };
}

function parseNumericFields(
  record: Readonly<Record<string, JsonValue>>,
): Resolution<NumericFields> {
  const seqConfidence = parseSeqAndConfidence(record);
  if (!seqConfidence.ok) return seqConfidence;
  const times = parseObservedAndExpires(record);
  if (!times.ok) return times;
  return {
    ok: true,
    value: {
      seq: seqConfidence.value.seq,
      confidence: seqConfidence.value.confidence,
      observedAt: times.value.observedAt,
      expiresAt: times.value.expiresAt,
    },
  };
}

function parseRangeField(raw: JsonValue | undefined): Resolution<CopySignalV2Range | null> {
  if (raw === undefined) return { ok: true, value: null };
  if (!isJsonObject(raw)) return fail("invalid_field", "range must be an object");
  for (const key of Object.keys(raw)) {
    if (!RANGE_FIELD_NAMES.has(key)) {
      return fail("invalid_schema", `unknown range field: ${key}`);
    }
  }
  const lowerBinId = readNumber(raw.lowerBinId);
  const upperBinId = readNumber(raw.upperBinId);
  if (
    lowerBinId === null ||
    upperBinId === null ||
    !Number.isSafeInteger(lowerBinId) ||
    !Number.isSafeInteger(upperBinId)
  ) {
    return fail("invalid_field", "range bounds must be safe integers");
  }
  if (lowerBinId > upperBinId) {
    return fail("invalid_field", "range.lowerBinId must be <= range.upperBinId");
  }
  return { ok: true, value: { lowerBinId, upperBinId } };
}

function parseDistributionField(
  raw: JsonValue | undefined,
): Resolution<CopySignalV2Distribution | null> {
  if (raw === undefined) return { ok: true, value: null };
  const distribution = readString(raw);
  if (distribution === null || !DISTRIBUTION_VALUES.has(distribution)) {
    return fail("invalid_field", "shape must be spot, curve, bidask, or auto");
  }
  // SAFETY: DISTRIBUTION_VALUES membership check above establishes the shape union.
  return { ok: true, value: distribution as CopySignalV2Distribution };
}

function parseWeightField(raw: JsonValue | undefined): Resolution<number | null> {
  if (raw === undefined) return { ok: true, value: null };
  const weight = readNumber(raw);
  if (weight === null || weight <= 0 || weight > 1) {
    return fail("invalid_field", "weight must be a fraction in (0, 1] (never a USD amount)");
  }
  return { ok: true, value: weight };
}

function parseSignatureField(raw: JsonValue | undefined): string | null {
  const signature = readString(raw);
  if (signature === null || decodeSignature(signature) === null) return null;
  return signature;
}

interface OptionalSignalFields {
  readonly range: CopySignalV2Range | null;
  readonly distribution: CopySignalV2Distribution | null;
  readonly weight: number | null;
}

function parseOptionalSignalFields(
  record: Readonly<Record<string, JsonValue>>,
): Resolution<OptionalSignalFields> {
  const range = parseRangeField(record.range);
  if (!range.ok) return range;
  const distribution = parseDistributionField(record["shape"]);
  if (!distribution.ok) return distribution;
  const weight = parseWeightField(record.weight);
  if (!weight.ok) return weight;
  return {
    ok: true,
    value: { range: range.value, distribution: distribution.value, weight: weight.value },
  };
}

function parseSignatureForRecord(
  record: Readonly<Record<string, JsonValue>>,
  allowSignature: boolean,
): Resolution<string | null> {
  if (!allowSignature) return { ok: true, value: null };
  const signature = parseSignatureField(record.signature);
  if (signature === null) {
    return fail("signature_invalid", "signature must be a base64 Ed25519 signature");
  }
  return { ok: true, value: signature };
}

function assembleSignalPayload(
  text: TextFields,
  numeric: NumericFields,
  optional: OptionalSignalFields,
): MutableSignalPayload {
  const payload: MutableSignalPayload = {
    schemaVersion: COPY_SIGNAL_V2_SCHEMA_VERSION,
    feedId: text.feedId,
    seq: numeric.seq,
    creatorHandle: text.creatorHandle,
    creatorWallet: text.creatorWallet,
    poolAddress: text.poolAddress,
    action: text.action,
    confidence: numeric.confidence,
    observedAt: numeric.observedAt,
    expiresAt: numeric.expiresAt,
  };
  if (optional.range !== null) payload.range = optional.range;
  if (optional.distribution !== null) payload["shape"] = optional.distribution;
  if (optional.weight !== null) payload.weight = optional.weight;
  return payload;
}

function parsePayloadRecord(
  record: Readonly<Record<string, JsonValue>>,
  allowSignature: boolean,
): PayloadParseResult {
  const unknownReason = unknownFieldReason(record, allowSignature);
  if (unknownReason !== null) return fail("invalid_schema", unknownReason);
  if (readNumber(record.schemaVersion) !== COPY_SIGNAL_V2_SCHEMA_VERSION) {
    return fail(
      "invalid_schema",
      `unsupported copy-signal schemaVersion (expected ${COPY_SIGNAL_V2_SCHEMA_VERSION})`,
    );
  }
  const text = parseTextFields(record);
  if (!text.ok) return text;
  const numeric = parseNumericFields(record);
  if (!numeric.ok) return numeric;
  const optional = parseOptionalSignalFields(record);
  if (!optional.ok) return optional;
  const signature = parseSignatureForRecord(record, allowSignature);
  if (!signature.ok) return signature;
  return {
    ok: true,
    parsed: {
      payload: assembleSignalPayload(text.value, numeric.value, optional.value),
      signature: signature.value,
    },
  };
}

function canonicalCopySignalV2Payload(payload: CopySignalV2Payload): string {
  const entries: Array<readonly [string, JsonValue]> = [
    ["action", payload.action],
    ["confidence", payload.confidence],
    ["creatorHandle", payload.creatorHandle],
    ["creatorWallet", payload.creatorWallet],
    ["expiresAt", payload.expiresAt],
    ["feedId", payload.feedId],
    ["observedAt", payload.observedAt],
    ["poolAddress", payload.poolAddress],
  ];
  if (payload.range !== undefined) {
    entries.push([
      "range",
      { lowerBinId: payload.range.lowerBinId, upperBinId: payload.range.upperBinId },
    ]);
  }
  entries.push(["schemaVersion", payload.schemaVersion], ["seq", payload.seq]);
  if (payload["shape"] !== undefined) entries.push(["shape", payload["shape"]]);
  if (payload.weight !== undefined) entries.push(["weight", payload.weight]);
  return `${COPY_SIGNAL_V2_SIGNING_DOMAIN}${JSON.stringify(Object.fromEntries(entries))}`;
}

/** Sign a validated v2 payload; throws on invalid payload or key material. */
export function signCopySignalV2(
  payload: CopySignalV2Payload,
  privateKey: CopySignalV2KeyMaterial,
): CopySignalV2Envelope {
  const signingKey = parseEd25519PrivateKey(privateKey);
  if (!isJsonObject(payload)) {
    throw new Error("copy-signal v2 payload must be an object");
  }
  const parsed = parsePayloadRecord(payload, false);
  if (!parsed.ok) throw new Error(`invalid copy-signal v2 payload: ${parsed.reason}`);
  const canonical = canonicalCopySignalV2Payload(parsed.parsed.payload);
  const signature = sign(null, Buffer.from(canonical, "utf8"), signingKey).toString("base64");
  return { ...parsed.parsed.payload, signature };
}

function resolveMaxSkew(raw: number | undefined): Resolution<number> {
  if (raw === undefined) return { ok: true, value: DEFAULT_COPY_SIGNAL_V2_MAX_FUTURE_SKEW_MS };
  if (!Number.isFinite(raw) || raw < 0) {
    return fail("invalid_options", "maxFutureSkewMs must be a finite non-negative number");
  }
  return { ok: true, value: raw };
}

function resolveVerifyOptions(
  options: VerifyCopySignalV2Options,
): Resolution<ResolvedVerifyOptions> {
  if (!isJsonObject(options)) {
    return fail("invalid_options", "verify options must be an object");
  }
  const nowMs = readNumber(options.nowMs);
  if (nowMs === null) return fail("invalid_options", "nowMs must be a finite number");
  const publicKey = resolveEd25519PublicKey(options.publicKeyPem);
  if (publicKey === null) {
    return fail("invalid_pubkey", "publicKeyPem must be an Ed25519 public key");
  }
  const skew = resolveMaxSkew(options.maxFutureSkewMs);
  if (!skew.ok) return skew;
  return { ok: true, value: { nowMs, publicKey, maxFutureSkewMs: skew.value } };
}

function parseRawSignalRecord<T>(raw: T):
  | { readonly ok: true; readonly record: Readonly<Record<string, JsonValue>> }
  | {
      readonly ok: false;
      readonly code: CopySignalV2ErrorCode;
      readonly reason: string;
    } {
  const text = readString(raw);
  if (text !== null) {
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail("invalid_json", "copy-signal v2 envelope is not valid JSON");
    }
    return isJsonObject(parsed)
      ? { ok: true, record: parsed }
      : fail("invalid_schema", "copy-signal v2 envelope JSON must be an object");
  }
  return isJsonObject(raw)
    ? { ok: true, record: raw }
    : fail("invalid_schema", "copy-signal v2 envelope must be an object or JSON string");
}

function verifyCanonicalSignature(
  canonical: string,
  signature: string,
  publicKey: KeyObject,
): boolean {
  const signatureBytes = decodeSignature(signature);
  if (signatureBytes === null) return false;
  try {
    return verify(null, Buffer.from(canonical, "utf8"), publicKey, signatureBytes);
  } catch {
    return false;
  }
}

function checkSignalTime(
  payload: CopySignalV2Payload,
  nowMs: number,
  maxFutureSkewMs: number,
): { readonly ok: false; readonly code: CopySignalV2ErrorCode; readonly reason: string } | null {
  if (nowMs > payload.expiresAt) {
    return fail("expired", "copy-signal v2 envelope is expired");
  }
  if (payload.observedAt - nowMs > maxFutureSkewMs) {
    return fail("future_observed_at", "copy-signal v2 observedAt is too far in the future");
  }
  return null;
}

function checkSignalBinding(
  payload: CopySignalV2Payload,
  options: VerifyCopySignalV2Options,
): { readonly ok: false; readonly code: CopySignalV2ErrorCode; readonly reason: string } | null {
  if (options.expectedFeedId !== undefined) {
    const expected = readString(options.expectedFeedId);
    if (expected === null || expected !== payload.feedId) {
      return fail("feed_mismatch", "copy-signal v2 feedId does not match the expected feed");
    }
  }
  if (options.lastSeenSeq !== undefined) {
    const last = readNumber(options.lastSeenSeq);
    if (last === null) return fail("invalid_options", "lastSeenSeq must be a finite number");
    if (payload.seq <= last) {
      return fail(
        "replay_or_out_of_order",
        `copy-signal v2 seq ${payload.seq} is not greater than last seen seq ${last}`,
      );
    }
  }
  return null;
}

function verifyParsedEnvelope(
  parsed: ParsedSignalPayload,
  options: VerifyCopySignalV2Options,
  resolved: ResolvedVerifyOptions,
): CopySignalV2Verdict {
  const signature = parsed.signature;
  if (signature === null) {
    return fail("signature_invalid", "copy-signal v2 signature is missing");
  }
  const canonical = canonicalCopySignalV2Payload(parsed.payload);
  if (!verifyCanonicalSignature(canonical, signature, resolved.publicKey)) {
    return fail("signature_invalid", "copy-signal v2 Ed25519 signature is invalid");
  }
  const timeFailure = checkSignalTime(parsed.payload, resolved.nowMs, resolved.maxFutureSkewMs);
  if (timeFailure !== null) return timeFailure;
  const bindingFailure = checkSignalBinding(parsed.payload, options);
  if (bindingFailure !== null) return bindingFailure;
  if (options.replayGuard !== undefined) {
    const accepted = options.replayGuard.accept(parsed.payload.feedId, parsed.payload.seq);
    if (!accepted) {
      return fail(
        "replay_or_out_of_order",
        `copy-signal v2 seq ${parsed.payload.seq} was already seen or out of order`,
      );
    }
  }
  return { ok: true, envelope: { ...parsed.payload, signature } };
}

/**
 * Verify one raw v2 envelope (JSON string or object). Never throws on
 * untrusted input. Optional replay guard advances only after every check
 * passes, so forged/expired signals can never poison the sequence window.
 */
export function verifyCopySignalV2<T>(
  raw: T,
  options: VerifyCopySignalV2Options,
): CopySignalV2Verdict {
  try {
    const resolved = resolveVerifyOptions(options);
    if (!resolved.ok) return resolved;
    const rawRecord = parseRawSignalRecord(raw);
    if (!rawRecord.ok) return rawRecord;
    const parsed = parsePayloadRecord(rawRecord.record, true);
    if (!parsed.ok) return parsed;
    return verifyParsedEnvelope(parsed.parsed, options, resolved.value);
  } catch (error) {
    return fail("invalid_schema", `copy-signal v2 verification failed: ${errorText(error)}`);
  }
}

/** Replay-protected verification wrapper; see `verifyCopySignalV2`. */
export function evaluateCopySignalV2<T>(
  raw: T,
  options: VerifyCopySignalV2Options,
): CopySignalV2Verdict {
  return verifyCopySignalV2(raw, options);
}

/**
 * Per-feed monotonic sequence guard. `accept` advances only for a strictly
 * greater non-negative safe integer `seq` and is idempotent on rejection.
 */
export class CopySignalReplayGuard {
  private readonly lastSeqByFeed = new Map<string, number>();

  lastSeenSeq(feedId: string): number | null {
    return this.lastSeqByFeed.get(feedId) ?? null;
  }

  isAcceptable(feedId: string, seq: number): boolean {
    if (feedId.length === 0 || !Number.isSafeInteger(seq) || seq < 0) return false;
    const last = this.lastSeqByFeed.get(feedId);
    return last === undefined || seq > last;
  }

  accept(feedId: string, seq: number): boolean {
    if (!this.isAcceptable(feedId, seq)) return false;
    this.lastSeqByFeed.set(feedId, seq);
    return true;
  }

  reset(feedId?: string): void {
    if (feedId === undefined) this.lastSeqByFeed.clear();
    else this.lastSeqByFeed.delete(feedId);
  }
}

function failOpenCandidate(reason: string): FollowerCopySignalV2Candidate {
  return {
    action: null,
    confidence: 0,
    poolAddress: null,
    effectiveCapUsd: 0,
    maxEntrySizeUsd: 0,
    weight: 0,
    localExitSovereign: false,
    reason,
  };
}

function candidateWithMetadata(
  candidate: MutableCandidate,
  envelope: CopySignalV2Envelope,
): FollowerCopySignalV2Candidate {
  if (envelope.range !== undefined) candidate.range = envelope.range;
  if (envelope["shape"] !== undefined) candidate["shape"] = envelope["shape"];
  return candidate;
}

function parseEnvelopeObject(value: JsonValue | undefined): CopySignalV2Envelope | null {
  if (!isJsonObject(value)) return null;
  const parsed = parsePayloadRecord(value, true);
  if (!parsed.ok || parsed.parsed.signature === null) return null;
  return { ...parsed.parsed.payload, signature: parsed.parsed.signature };
}

function resolveRawEnvelope(
  raw: JsonValue,
  context: FollowerCopySignalV2Context,
): EnvelopeResolution {
  const envelope = parseEnvelopeObject(raw);
  if (envelope === null) return { ok: false, reason: "copy-signal v2 envelope is malformed" };
  const nowMs = readNumber(context.nowMs);
  if (context.publicKeyPem === undefined || nowMs === null) {
    return {
      ok: false,
      reason: "verification context required for raw copy-signal v2 envelope",
    };
  }
  const verdict = verifyCopySignalV2(envelope, {
    nowMs,
    publicKeyPem: context.publicKeyPem,
    maxFutureSkewMs: context.maxFutureSkewMs,
  });
  return verdict.ok
    ? { ok: true, envelope: verdict.envelope }
    : { ok: false, reason: verdict.reason };
}

function resolveVerdictInput(
  input: Readonly<Record<string, JsonValue>>,
  flag: boolean,
  context: FollowerCopySignalV2Context,
): EnvelopeResolution | null {
  if (!flag) {
    const code = readString(input.code);
    const reason = readString(input.reason) ?? "signal verification failed";
    return {
      ok: false,
      reason: code === null ? reason : `signal verification failed (${code}): ${reason}`,
    };
  }
  const envelope = parseEnvelopeObject(input.envelope);
  if (envelope === null) return { ok: false, reason: "verified signal envelope is malformed" };
  if (context.publicKeyPem !== undefined && context.nowMs !== undefined) {
    const verdict = verifyCopySignalV2(envelope, {
      nowMs: context.nowMs,
      publicKeyPem: context.publicKeyPem,
      maxFutureSkewMs: context.maxFutureSkewMs,
    });
    return verdict.ok
      ? { ok: true, envelope: verdict.envelope }
      : { ok: false, reason: verdict.reason };
  }
  return { ok: true, envelope };
}

function checkContextTime(
  envelope: CopySignalV2Envelope,
  context: FollowerCopySignalV2Context,
): string | null {
  if (context.nowMs === undefined) return null;
  const nowMs = readNumber(context.nowMs);
  if (nowMs === null) return "nowMs must be a finite number";
  const skew = resolveMaxSkew(context.maxFutureSkewMs);
  if (!skew.ok) return skew.reason;
  if (nowMs > envelope.expiresAt) return "copy-signal v2 envelope is expired";
  if (envelope.observedAt - nowMs > skew.value) {
    return "copy-signal v2 observedAt is too far in the future";
  }
  return null;
}

function resolveEnvelopeInput(
  input: FollowerCopySignalV2Input,
  context: FollowerCopySignalV2Context,
): EnvelopeResolution {
  if (input === null || input === undefined) {
    return { ok: false, reason: "no copy-signal v2 signal available" };
  }
  if (!isJsonObject(input)) {
    return { ok: false, reason: "copy-signal v2 input is malformed" };
  }
  const verdictFlag = readBoolean(input.ok);
  const resolved =
    verdictFlag === null
      ? resolveRawEnvelope(input, context)
      : resolveVerdictInput(input, verdictFlag, context);
  if (resolved === null) return { ok: false, reason: "copy-signal v2 input is malformed" };
  if (!resolved.ok) return resolved;
  const timeFailure = checkContextTime(resolved.envelope, context);
  if (timeFailure !== null) return { ok: false, reason: timeFailure };
  return resolved;
}

function resolveLocalCapUsd(context: FollowerCopySignalV2Context): number | null {
  const candidates = [context.localMaxEntrySizeUsd, context.localCapUsd, context.maxEntrySizeUsd];
  for (const candidate of candidates) {
    const value = readNumber(candidate);
    if (value !== null) return value > 0 ? value : null;
  }
  return null;
}

function clampSignalWeight(weight: number | undefined): number {
  const value = readNumber(weight);
  if (weight === undefined) return 1;
  if (value === null) return 0;
  return Math.min(1, Math.max(0, value));
}

function localExitCandidate(resolution: EnvelopeResolution): FollowerCopySignalV2Candidate {
  const base: MutableCandidate = {
    action: "EXIT",
    confidence: 1,
    poolAddress: resolution.ok ? resolution.envelope.poolAddress : null,
    effectiveCapUsd: 0,
    maxEntrySizeUsd: 0,
    weight: 0,
    localExitSovereign: true,
    reason:
      "follower local EXIT is sovereign — creator signals cannot downgrade or block local exits",
  };
  return resolution.ok ? candidateWithMetadata(base, resolution.envelope) : base;
}

function compileVerifiedEnvelope(
  envelope: CopySignalV2Envelope,
  context: FollowerCopySignalV2Context,
  action: CopySignalV2Action,
): FollowerCopySignalV2Candidate {
  const weight = clampSignalWeight(envelope.weight);
  if (action === "ENTER") {
    const localCap = resolveLocalCapUsd(context);
    if (localCap === null) {
      return failOpenCandidate("local max entry size is unknown or non-positive");
    }
    const effectiveCapUsd = Math.min(localCap, localCap * weight);
    const candidate: MutableCandidate = {
      action: "ENTER",
      confidence: envelope.confidence,
      poolAddress: envelope.poolAddress,
      effectiveCapUsd,
      maxEntrySizeUsd: effectiveCapUsd,
      weight,
      localExitSovereign: false,
      reason: "copy-signal v2 ENTER scaled down within the follower local cap",
    };
    return candidateWithMetadata(candidate, envelope);
  }
  if (action === "EXIT") {
    const candidate: MutableCandidate = {
      action: "EXIT",
      confidence: 1,
      poolAddress: envelope.poolAddress,
      effectiveCapUsd: 0,
      maxEntrySizeUsd: 0,
      weight,
      localExitSovereign: false,
      reason: "creator EXIT maps to a follower EXIT hint at confidence 1",
    };
    return candidateWithMetadata(candidate, envelope);
  }
  const candidate: MutableCandidate = {
    action,
    confidence: envelope.confidence,
    poolAddress: envelope.poolAddress,
    effectiveCapUsd: 0,
    maxEntrySizeUsd: 0,
    weight,
    localExitSovereign: false,
    reason: `copy-signal v2 ${action} hint passed through without sizing authority`,
  };
  return candidateWithMetadata(candidate, envelope);
}

/**
 * Compile a verified v2 signal into a follower candidate while preserving
 * follower sovereignty. Feed outage / invalid / expired input fails OPEN
 * (`action: null`); a local EXIT always wins; `weight` only scales the local
 * cap down (`min(localCap, localCap * weight)`), never above it.
 */
export async function compileFollowerCopySignalV2(
  input: FollowerCopySignalV2Input,
  context: FollowerCopySignalV2Context,
  deps: CopySignalKernelDeps = {},
): Promise<FollowerCopySignalV2Candidate> {
  const resolution = resolveEnvelopeInput(input, context);
  if (context.localExit === true) return localExitCandidate(resolution);
  if (!resolution.ok) return failOpenCandidate(resolution.reason);
  if (context.feedHealthy === false) {
    return failOpenCandidate("feed is unhealthy — local engine continues unimpeded");
  }
  const action = await copySignalFollowerActionKernel(
    {
      localExit: false,
      validSignal: true,
      creatorAction: resolution.envelope.action,
    },
    deps,
  );
  if (action === null) {
    return failOpenCandidate(
      "copy-signal v2 follower action unavailable — local engine continues unimpeded",
    );
  }
  return compileVerifiedEnvelope(resolution.envelope, context, action);
}
