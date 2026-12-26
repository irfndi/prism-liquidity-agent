// oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-known-value-widening, anti-slop/no-chained-type-assertions -- this module IS the fixture format's I/O boundary: it inspects arbitrary runtime values produced by a cycle and arbitrary parsed JSON read back from disk before any domain type exists, so `typeof` branching and string-keyed dictionaries are the parsing step these rules ask for rather than a way around it.
/**
 * Record-and-replay fixture format for one scan cycle.
 *
 * A fixture is the smallest honest description of a cycle's INPUT surface plus
 * the decision TRACE that cycle produced:
 *
 *   - `config`    the resolved AppConfig, secrets redacted (see REDACTED_CONFIG_KEYS)
 *   - `seed`      the DB rows the cycle starts from (schema-driven row dump)
 *   - `boundary`  every external-service call the cycle made, keyed by
 *                 service + method + argument digest, in call order
 *   - `network`   HTTP the cycle issued outside those services
 *   - `expect`    the decision trace the captured cycle produced
 *
 * Values travel in a tagged JSON encoding (`$bigint`, `$set`, `$date`,
 * `$bytes`, `$number`) so the round-trip preserves domain types that plain JSON
 * drops, and the canonical encoder (sorted keys, no whitespace) makes two
 * semantically equal fixtures byte-identical regardless of key order or
 * pretty-printing.
 */
import { createHash } from "node:crypto";
import type { AppConfig } from "../config-service.js";

export const CYCLE_FIXTURE_FORMAT = "prism-cycle-fixture";
export const CYCLE_FIXTURE_VERSION = 1;

/** Tagged, JSON-safe representation of a captured value. */
export type Captured =
  | string
  | number
  | boolean
  | null
  | Captured[]
  | { readonly [key: string]: Captured };

export interface RecordedOutcome {
  /** `ok` carries the success value; `fail` carries the error's message. */
  readonly kind: "ok" | "fail";
  /** Set when the failure came from a defect (Effect.die) rather than a typed error. */
  readonly defect?: boolean;
  /** Set when the captured method returned a plain value instead of an Effect. */
  readonly sync?: boolean;
  /**
   * The failing value's `name` and Effect `_tag`, so a replay rebuilds a failure
   * the engine's handlers still recognise (a domain error like
   * DiscoverPoolsError is handled differently from a generic Error).
   */
  readonly errorName?: string;
  readonly errorTag?: string;
  /**
   * The failure's own fields (its schema props), so a replay can rebuild the
   * class its handlers branch on rather than an `Error` that only looks like one.
   */
  readonly fields?: { readonly [key: string]: Captured };
  readonly value: Captured;
}

export interface RecordedCall {
  /** Digest of the canonical argument list — the replay lookup key. */
  readonly argsKey: string;
  /** Canonical argument list, kept for debugging a fixture by hand. */
  readonly args: string;
  readonly outcome: RecordedOutcome;
}

/** service name -> method name -> calls in the order the cycle made them. */
export type BoundaryRecording = { readonly [service: string]: RecordedMethods };
type RecordedMethods = { readonly [method: string]: RecordedCall[] };

/** method+url+body digest -> recorded answers, in call order. */
export type NetworkRecording = RecordedMethods;

export interface CycleFixtureSeed {
  /** table name -> rows (column name -> value), in insertion order. */
  readonly tables: { readonly [table: string]: ReadonlyArray<RecordedRow> };
}
export type RecordedRow = { readonly [column: string]: Captured };

export interface CycleTraceSummary {
  readonly scanned: number;
  readonly decided: number;
  readonly executed: number;
  readonly failed: number;
}

export interface CycleTraceDecision {
  readonly poolAddress: string | null;
  readonly action: string;
  readonly confidence: number | null;
  readonly reasoning: string;
  readonly executed: boolean;
  readonly error: string | null;
  readonly riskApproved: boolean | null;
  readonly riskReason: string | null;
  readonly ruleIds: readonly string[];
  readonly metrics: Captured;
}

export interface CycleTrace {
  readonly summary: CycleTraceSummary;
  readonly decisions: ReadonlyArray<CycleTraceDecision>;
}

export interface CycleFixture {
  readonly format: typeof CYCLE_FIXTURE_FORMAT;
  readonly version: typeof CYCLE_FIXTURE_VERSION;
  readonly prismVersion: string;
  /** Frozen wall clock the capture ran under; replay re-uses it verbatim. */
  readonly frozenAtMs: number;
  /** Config keys whose values were replaced before the fixture was written. */
  readonly redactions: ReadonlyArray<string>;
  readonly config: RecordedRow;
  readonly seed: CycleFixtureSeed;
  readonly boundary: BoundaryRecording;
  /**
   * HTTP the cycle issued OUTSIDE a service boundary (token-risk overlay,
   * update check, telemetry). Answered from the recording on replay so a
   * replayed cycle never touches the network.
   */
  readonly network: NetworkRecording;
  readonly expect: CycleTrace;
}

/**
 * Config keys whose values never leave the machine they were captured on.
 * Redaction replaces the value with a placeholder and records the key name in
 * `redactions`; replay never needs them because the external services that
 * would consume them are served from `boundary` instead of live.
 */
const REDACTED_CONFIG_KEYS: ReadonlyArray<string> = [
  "walletPrivateKey",
  "walletKeypairPath",
  "heliusApiKey",
  "prismApiKey",
  "apiKey",
  "githubToken",
  "cloudflareApiToken",
  "copySignalsToken",
  "telegramBotToken",
  "telegramChatId",
  "alertDiscordWebhookUrl",
  "alertSlackWebhookUrl",
  "alertWebhookUrl",
  "alertWebhookToken",
  "solanaRpcUrl",
  "solanaRpcFallbackUrl",
  "solanaSendTxRpcUrl",
  // History endpoints inherit the resolved RPC URLs, so a private endpoint's
  // path credential would otherwise ride into the fixture under another name.
  "txHistoryRpcUrl",
  "txHistoryRpcFallbackUrl",
  "systemOneApiKey",
];

/**
 * Key-name shapes that must never survive redaction (defence in depth). The
 * `token$` tail is what catches credentials whose name carries no "key"/"secret"
 * hint — `githubToken`, `cloudflareApiToken`, `copySignalsToken` — which an
 * earlier spelling-only rule let through.
 */
const SECRET_KEY_PATTERN = /(private.?key|api.?key|secret|passphrase|mnemonic|bot.?token|token$)/i;

export const REDACTION_PLACEHOLDER = "[redacted]";

function textOf(value: Captured): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Encode a runtime value into the tagged JSON form. */
// oxlint-disable-next-line complexity -- one branch per representable runtime type; a table would hide the tagging order.
export function encodeCaptured(value: unknown): Captured {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    // JSON cannot round-trip NaN/Infinity; the tagged form can.
    return Number.isFinite(value) ? value : { $number: String(value) };
  }
  if (value instanceof Date) return { $date: value.getTime() };
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("base64") };
  if (value instanceof Set) {
    return { $set: [...value].map((entry) => encodeCaptured(entry)) };
  }
  if (value instanceof Map) {
    const entries: Record<string, Captured> = {};
    for (const [key, entry] of value) entries[key] = encodeCaptured(entry);
    return { $map: entries };
  }
  if (Array.isArray(value)) return value.map((entry) => encodeCaptured(entry));
  const out: Record<string, Captured> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    out[key] = encodeCaptured(entry);
  }
  return out;
}

/** Decode the tagged JSON form back into runtime values. */
// oxlint-disable-next-line complexity -- one branch per tag; the tagged forms are the format's whole contract.
/** The runtime form a decoded fixture value takes. */
export type DecodedValue =
  | string
  | number
  | boolean
  | bigint
  | Date
  | Uint8Array
  | null
  | ReadonlyMap<string, DecodedValue>
  | ReadonlySet<DecodedValue>
  | DecodedValue[]
  | { readonly [key: string]: DecodedValue };

// oxlint-disable-next-line complexity -- one branch per tag; the tagged forms are the format's whole contract.
export function decodeCaptured(value: Captured): DecodedValue {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => decodeCaptured(entry));
  const keys: string[] = Object.keys(value);
  if (keys.length === 1) {
    const tag = keys[0] ?? "";
    const payload = value[tag] ?? null;
    if (tag === "$bigint") return BigInt(textOf(payload));
    if (tag === "$date") return new Date(Number(textOf(payload)));
    if (tag === "$number") return Number(textOf(payload));
    if (tag === "$bytes") return new Uint8Array(Buffer.from(textOf(payload), "base64"));
    if (tag === "$set") {
      return new Set(Array.isArray(payload) ? payload.map((entry) => decodeCaptured(entry)) : []);
    }
    if (
      tag === "$map" &&
      payload !== null &&
      typeof payload === "object" &&
      !Array.isArray(payload)
    ) {
      const out = new Map<string, DecodedValue>();
      for (const [key, entry] of Object.entries(payload)) out.set(key, decodeCaptured(entry));
      return out;
    }
  }
  const out: Record<string, DecodedValue> = {};
  for (const [key, entry] of Object.entries(value)) out[key] = decodeCaptured(entry);
  return out;
}

/**
 * Canonical JSON: object keys sorted, no whitespace, tagged values only. Two
 * semantically equal documents serialize to identical bytes, so a replay
 * comparison cannot be fooled by formatting.
 */
export function canonicalJson(value: Captured): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const keys = Object.keys(value).sort();
  const body = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`);
  return `{${body.join(",")}}`;
}

/**
 * Narrow a decoded fixture value to a contract the fixture is known to carry.
 * One documented hop instead of an assertion chain at every consumer.
 */
export function decodedAs<T>(value: unknown): T {
  // SAFETY: the caller names a contract the codec produced the value from (the
  // fixture records the config/seed/recording that contract was built from).
  return value as T;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Replay lookup key for a call's argument list. */
export function argsKey(args: unknown): string {
  return sha256Hex(canonicalJson(encodeCaptured(args))).slice(0, 32);
}

// ─── Config redaction ───────────────────────────────────────────────────────

/**
 * Redact a resolved AppConfig for the fixture. Every key in
 * REDACTED_CONFIG_KEYS, plus anything that looks like a credential by name, is
 * replaced by REDACTION_PLACEHOLDER. Values are recursively encoded so
 * ReadonlySet/Map config fields survive the JSON round-trip.
 */
export function redactConfig(config: AppConfig): {
  readonly config: RecordedRow;
  readonly redactions: ReadonlyArray<string>;
} {
  const redactions: string[] = [];
  const out: Record<string, Captured> = {};
  const record = decodedAs<Record<string, unknown>>(config);
  for (const key of Object.keys(record).sort()) {
    const value = record[key];
    if (
      REDACTED_CONFIG_KEYS.includes(key) ||
      (SECRET_KEY_PATTERN.test(key) && value !== undefined)
    ) {
      if (value !== undefined && value !== "" && value !== null) redactions.push(key);
      out[key] = REDACTION_PLACEHOLDER;
      continue;
    }
    out[key] = encodeCaptured(value);
  }
  return { config: out, redactions };
}

/**
 * Fail closed when a serialized fixture still carries credential-shaped text.
 * This is the check behind the redaction claim: the capture path runs it before
 * writing, and bench/replay-determinism.test.ts pins it.
 */
function binaryBodyHeaderValue(headers: Captured | undefined): string | null {
  if (!Array.isArray(headers)) return null;
  for (const pair of headers) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const [key, value] = pair;
    if (
      typeof key === "string" &&
      typeof value === "string" &&
      key.toLowerCase() === "content-type"
    ) {
      return value;
    }
  }
  return null;
}

/** Replace every recorded binary body's base64 with its decoded text so the
 *  credential scan sees what the response actually carried (and never matches
 *  base64 runs). */
function decodedBinaryBody(call: RecordedCall): { encoded: string; decoded: string } | null {
  if (call.outcome.kind !== "ok") return null;
  const value = call.outcome.value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const contentType = binaryBodyHeaderValue(value["headers"]);
  if (contentType === null || !/binary|octet-stream|zstd|gzip/i.test(contentType)) return null;
  const body = value["body"];
  if (typeof body !== "string" || body.length === 0) return null;
  return { encoded: body, decoded: Buffer.from(body, "base64").toString("utf8") };
}

function scanTextWithDecodedBinaryBodies(fixture: CycleFixture): string {
  let text = canonicalJson(encodeCaptured(fixture));
  for (const calls of Object.values(fixture.network)) {
    for (const call of calls) {
      const body = decodedBinaryBody(call);
      if (body !== null) text = text.split(body.encoded).join(body.decoded);
    }
  }
  return text;
}

export function findCredentialText(fixture: CycleFixture): string[] {
  const hits: string[] = [];
  const text = scanTextWithDecodedBinaryBodies(fixture);
  const patterns: ReadonlyArray<readonly [string, RegExp]> = [
    ["rpc-api-key-query", /api-key=(?!\[redacted\])/i],
    ["long-base58-run", /(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{80,}(?![A-Za-z0-9])/],
    ["sk-prefixed-token", /\bsk-[A-Za-z0-9]{16,}/],
    ["bearer-token", /Bearer\s+[A-Za-z0-9._-]{16,}/],
    ["https-url-with-credentials", /https?:\/\/[^\s"']*:[^\s"'@]*@/],
  ];
  for (const [name, pattern] of patterns) {
    if (pattern.test(text)) hits.push(name);
  }
  return hits;
}

// ─── Trace normalization ────────────────────────────────────────────────────

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Replace generated UUIDs with `uuid#<n>` in first-appearance order. The engine
 * mints ids through `crypto.randomUUID`, whose ESM binding cannot be frozen, so
 * a byte-identical trace needs this one normalization and nothing else.
 */
function normalizeGeneratedIds(value: Captured): Captured {
  const seen = new Map<string, number>();
  const walk = (node: Captured): Captured => {
    if (typeof node === "string") {
      return node.replace(UUID_PATTERN, (match) => {
        const key = match.toLowerCase();
        let index = seen.get(key);
        if (index === undefined) {
          index = seen.size + 1;
          seen.set(key, index);
        }
        return `uuid#${index}`;
      });
    }
    if (node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((entry) => walk(entry));
    const out: Record<string, Captured> = {};
    // Canonical key order before the walk: UUID numbers are handed out in
    // first-appearance order, so visiting keys in input order would make the
    // numbering depend on how the object was built.
    for (const key of Object.keys(node).sort()) {
      // SAFETY: `key` came from `Object.keys(node)`, so `node[key]` is a member
      // of the same Captured object being walked.
      out[key] = walk(node[key] as Captured);
    }
    return out;
  };
  return walk(value);
}

/** Canonical, id-normalized text of a trace — the value replay compares. */
export function traceText(trace: CycleTrace): string {
  const encoded = encodeCaptured(trace);
  return canonicalJson(normalizeGeneratedIds(encoded));
}

export function traceDigest(trace: CycleTrace): string {
  return sha256Hex(traceText(trace));
}

// ─── Fixture parsing ────────────────────────────────────────────────────────

export function serializeFixture(fixture: CycleFixture, format: "compact" | "pretty"): string {
  const encoded = encodeCaptured(fixture);
  return format === "pretty" ? JSON.stringify(encoded, null, 2) : canonicalJson(encoded);
}

export function parseFixture(text: string): CycleFixture {
  // SAFETY: the parsed document is validated immediately below before it is used as a fixture.
  const raw = JSON.parse(text) as Captured;
  const problems = validateFixtureDocument(raw);
  if (problems.length > 0) {
    throw new Error(`Not a usable cycle fixture: ${problems.join("; ")}`);
  }
  // SAFETY: validateFixtureDocument proved format, version and every required section above.
  // The parsed document is already the captured (tagged) form: decoding here
  // would turn an encoded `$set` into a Set and a second decode would then
  // flatten that Set to `{}`. Decode exactly once, at the consumer.
  return raw as unknown as CycleFixture;
}

/** Structural checks a fixture must pass before replay will trust it. */
function validateFixtureDocument(raw: Captured): string[] {
  const problems: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return ["root is not an object"];
  }
  if (raw.format !== CYCLE_FIXTURE_FORMAT) problems.push("wrong format tag");
  if (raw.version !== CYCLE_FIXTURE_VERSION) problems.push("unsupported version");
  if (typeof raw.frozenAtMs !== "number") problems.push("frozenAtMs missing");
  for (const key of ["config", "seed", "boundary", "expect"] as const) {
    const value = raw[key];
    if (value === null || typeof value !== "object") problems.push(`${key} missing`);
  }
  return problems;
}
