/**
 * Local-first, strictly opt-in fleet telemetry (Wave 6B-2, #496 §1; #896 Phase 0–1).
 *
 * Contract:
 * - Nothing is collected, written to the spool, or sent unless BOTH
 *   `PRISM_TELEMETRY=1|true|yes|on|y` AND the event category is enabled in the
 *   per-profile consent file `~/.config/prism/telemetry-consent.json` (0600).
 * - Categories are independent: `usage`, `crashes`, `pool-intel`, `rpc-health`,
 *   `systemone-calibration`, `strategy-marketplace` — every one defaults OFF.
 * - Events carry ONLY bucketed scalars + a public Solana pool address. Wallet
 *   keys, RPC URLs/API keys, auth headers, balances/USD amounts/PnL, hostnames,
 *   file paths, raw timestamps, and raw metrics are rejected fail-closed by
 *   both the Zod schema and `assertNoTelemetryPii`.
 * - The bounded NDJSON spool (`telemetry-spool.ndjson`, 0600) is local until an
 *   explicit opt-in upload endpoint is configured (`PRISM_TELEMETRY_ENDPOINT`
 *   or `PRISM_API_URL`); uploads are fail-open and never throw into callers.
 *   Disabling all categories wipes the spool; disabling one category purges
 *   that category's entries immediately.
 * - Spool/consent operations never throw into callers (fail-closed no-op).
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { getPrismUserConfigDir } from "./paths.js";
import { isSecureEndpointUrl } from "./endpoint-url.js";

// ─── Schema / consent constants ──────────────────────────────────────────────

export const FLEET_TELEMETRY_SCHEMA_VERSION = 1 as const;
export const FLEET_TELEMETRY_CONSENT_SCHEMA_VERSION = 1 as const;
export const FLEET_TELEMETRY_CONSENT_VERSION = "1";
export const FLEET_TELEMETRY_CONSENT_FILE = "telemetry-consent.json";
export const FLEET_TELEMETRY_SPOOL_FILE = "telemetry-spool.ndjson";
export const FLEET_TELEMETRY_DEFAULT_MAX_ENTRIES = 500;
export const FLEET_TELEMETRY_MASTER_ENV = "PRISM_TELEMETRY";

export const FLEET_TELEMETRY_CATEGORIES = [
  "usage",
  "crashes",
  "pool-intel",
  "rpc-health",
  "systemone-calibration",
  "strategy-marketplace",
] as const;

export type FleetTelemetryCategory = (typeof FLEET_TELEMETRY_CATEGORIES)[number];
export type TelemetryCategory = FleetTelemetryCategory;

export type FleetTelemetryConsentCategories = Readonly<Record<FleetTelemetryCategory, boolean>>;

export interface FleetTelemetryConsent {
  readonly schemaVersion: 1;
  readonly consentVersion: string;
  readonly installId: string;
  readonly categories: FleetTelemetryConsentCategories;
  readonly updatedAt: string;
  readonly lastSentAt: string | null;
}

// ─── Privacy-safe buckets ────────────────────────────────────────────────────

const QUARTER_HOUR_MS = 15 * 60 * 1000;
const FIRST_MS_AFTER_4_DIGIT_YEAR = Date.UTC(10_000, 0, 1);
const UNKNOWN_BUCKET = "unknown" as const;

const OOR_DURATION_BUCKETS = [
  "<1m",
  "1-5m",
  "5-15m",
  "15-60m",
  "1-4h",
  "4-24h",
  ">=24h",
  UNKNOWN_BUCKET,
] as const;

const EXIT_IMPACT_BUCKETS = [
  "<5bps",
  "5-15bps",
  "15-50bps",
  "50-100bps",
  "100-300bps",
  ">=300bps",
  UNKNOWN_BUCKET,
] as const;

const FEE_CAPTURE_BUCKETS = [
  "<0.25",
  "0.25-0.5",
  "0.5-0.75",
  "0.75-1.0",
  "1.0-1.5",
  "1.5-2.0",
  ">=2.0",
  UNKNOWN_BUCKET,
] as const;

const BIN_CONCENTRATION_BUCKETS = [
  "<0.05",
  "0.05-0.1",
  "0.1-0.25",
  "0.25-0.5",
  "0.5-1.0",
  "1.0-2.0",
  ">=2.0",
  UNKNOWN_BUCKET,
] as const;

const VOLUME_AUTHENTICITY_BUCKETS = [
  "<0.2",
  "0.2-0.4",
  "0.4-0.6",
  "0.6-0.75",
  "0.75-0.9",
  "0.9-1.0",
  UNKNOWN_BUCKET,
] as const;

const LATENCY_BUCKETS = [
  "<50ms",
  "50-100ms",
  "100-250ms",
  "250-500ms",
  "500-1000ms",
  "1000-3000ms",
  ">=3000ms",
  UNKNOWN_BUCKET,
] as const;

const PROBABILITY_BUCKETS = [
  "0.0-0.1",
  "0.1-0.2",
  "0.2-0.3",
  "0.3-0.4",
  "0.4-0.5",
  "0.5-0.6",
  "0.6-0.7",
  "0.7-0.8",
  "0.8-0.9",
  "0.9-1.0",
  UNKNOWN_BUCKET,
] as const;

export type TelemetryBucketLabel =
  | (typeof OOR_DURATION_BUCKETS)[number]
  | (typeof EXIT_IMPACT_BUCKETS)[number]
  | (typeof FEE_CAPTURE_BUCKETS)[number]
  | (typeof BIN_CONCENTRATION_BUCKETS)[number]
  | (typeof VOLUME_AUTHENTICITY_BUCKETS)[number]
  | (typeof LATENCY_BUCKETS)[number]
  | (typeof PROBABILITY_BUCKETS)[number];

const ALL_BUCKET_LABELS: ReadonlySet<string> = new Set<string>([
  ...OOR_DURATION_BUCKETS,
  ...EXIT_IMPACT_BUCKETS,
  ...FEE_CAPTURE_BUCKETS,
  ...BIN_CONCENTRATION_BUCKETS,
  ...VOLUME_AUTHENTICITY_BUCKETS,
  ...LATENCY_BUCKETS,
  ...PROBABILITY_BUCKETS,
]);

/**
 * Round a timestamp DOWN to its 15-minute UTC boundary (ISO string).
 * Non-finite values, negative timestamps, and timestamps outside the
 * 4-digit UTC year range (0000-9999) are rejected fail-closed instead of
 * fabricating an out-of-range epoch date.
 */
export function bucketTimestamp15m(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0 || ms >= FIRST_MS_AFTER_4_DIGIT_YEAR) {
    throw new RangeError("timestamp must be a non-negative ms value within UTC years 0000-9999");
  }
  const rounded = Math.floor(ms / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
  return new Date(rounded).toISOString();
}

function isFiniteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export function bucketOorDurationSec(sec: number): TelemetryBucketLabel {
  if (!isFiniteNonNegative(sec)) return UNKNOWN_BUCKET;
  if (sec < 60) return "<1m";
  if (sec < 300) return "1-5m";
  if (sec < 900) return "5-15m";
  if (sec < 3600) return "15-60m";
  if (sec < 4 * 3600) return "1-4h";
  if (sec < 24 * 3600) return "4-24h";
  return ">=24h";
}

export function bucketExitImpactBps(bps: number): TelemetryBucketLabel {
  if (!isFiniteNonNegative(bps)) return UNKNOWN_BUCKET;
  if (bps < 5) return "<5bps";
  if (bps < 15) return "5-15bps";
  if (bps < 50) return "15-50bps";
  if (bps < 100) return "50-100bps";
  if (bps < 300) return "100-300bps";
  return ">=300bps";
}

export function bucketFeeCaptureRatio(ratio: number): TelemetryBucketLabel {
  if (!isFiniteNonNegative(ratio)) return UNKNOWN_BUCKET;
  if (ratio < 0.25) return "<0.25";
  if (ratio < 0.5) return "0.25-0.5";
  if (ratio < 0.75) return "0.5-0.75";
  if (ratio < 1) return "0.75-1.0";
  if (ratio < 1.5) return "1.0-1.5";
  if (ratio < 2) return "1.5-2.0";
  return ">=2.0";
}

export function bucketBinConcentration(x: number): TelemetryBucketLabel {
  if (!isFiniteNonNegative(x)) return UNKNOWN_BUCKET;
  if (x < 0.05) return "<0.05";
  if (x < 0.1) return "0.05-0.1";
  if (x < 0.25) return "0.1-0.25";
  if (x < 0.5) return "0.25-0.5";
  if (x < 1) return "0.5-1.0";
  if (x < 2) return "1.0-2.0";
  return ">=2.0";
}

export function bucketVolumeAuthenticity(v: number): TelemetryBucketLabel {
  if (!Number.isFinite(v) || v < 0 || v > 1) return UNKNOWN_BUCKET;
  if (v < 0.2) return "<0.2";
  if (v < 0.4) return "0.2-0.4";
  if (v < 0.6) return "0.4-0.6";
  if (v < 0.75) return "0.6-0.75";
  if (v < 0.9) return "0.75-0.9";
  return "0.9-1.0";
}

export function bucketLatencyMs(ms: number): TelemetryBucketLabel {
  if (!isFiniteNonNegative(ms)) return UNKNOWN_BUCKET;
  if (ms < 50) return "<50ms";
  if (ms < 100) return "50-100ms";
  if (ms < 250) return "100-250ms";
  if (ms < 500) return "250-500ms";
  if (ms < 1000) return "500-1000ms";
  if (ms < 3000) return "1000-3000ms";
  return ">=3000ms";
}

const PROBABILITY_EDGES: ReadonlyArray<readonly [number, TelemetryBucketLabel]> = [
  [0.1, "0.0-0.1"],
  [0.2, "0.1-0.2"],
  [0.3, "0.2-0.3"],
  [0.4, "0.3-0.4"],
  [0.5, "0.4-0.5"],
  [0.6, "0.5-0.6"],
  [0.7, "0.6-0.7"],
  [0.8, "0.7-0.8"],
  [0.9, "0.8-0.9"],
];

export function bucketProbability(p: number): TelemetryBucketLabel {
  if (!Number.isFinite(p) || p < 0 || p > 1) return UNKNOWN_BUCKET;
  for (const [upper, label] of PROBABILITY_EDGES) {
    if (p < upper) return label;
  }
  return "0.9-1.0";
}

// ─── Privacy-safe event schema ───────────────────────────────────────────────

const BUCKET_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:(?:00|15|30|45):00\.000Z$/;
const SOLANA_PUBKEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SAFE_TOKEN_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const METRIC_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,47}$/;
const FLAG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const bucketTimestampSchema = z
  .string()
  .regex(BUCKET_TIMESTAMP_PATTERN, "timestamp must be a 15-minute UTC bucket");
const poolAddressSchema = z
  .string()
  .regex(SOLANA_PUBKEY_PATTERN, "poolAddress must be a public Solana pool address");
const safeTokenSchema = z.string().regex(SAFE_TOKEN_PATTERN, "unsafe token");
const bucketLabelSchema = z
  .string()
  .refine((value) => ALL_BUCKET_LABELS.has(value), "unrecognized bucket label");
const metricsSchema = z
  .record(z.string().regex(METRIC_NAME_PATTERN, "unsafe metric name"), bucketLabelSchema)
  .refine((metrics) => Object.keys(metrics).length <= 24, "too many metrics");
const forensicsFlagsSchema = z
  .array(z.string().regex(FLAG_PATTERN, "unsafe forensics flag"))
  .max(16);

const POOL_STATS_SOURCES = [
  "datapi",
  "geckoterminal",
  "heuristic",
  "unknown",
  "dexscreener",
  "dlmm-pro-api",
  "raydium-api-v3",
  "orca-api-v2",
] as const;
export type PoolObservationStatsSource = (typeof POOL_STATS_SOURCES)[number];

const SYSTEMONE_QUESTIONS = [
  "deposit_pick",
  "deposit_shape_clear",
  "toxic_flow",
  "recovery_hold",
  "oor_mean_revert",
  "drain_risk",
  "wash_manipulation",
  "spike_exhaustion",
  "rotation_worth_churn",
  "token_legit_ambiguous",
  "proposal_sanity",
  "alert_severity",
] as const;
export type SystemOneTelemetryQuestion = (typeof SYSTEMONE_QUESTIONS)[number];

export type RpcEndpointClass = "helius" | "triton" | "public" | "other";
export type RpcStatusClass = "429" | "5xx" | "timeout" | "ok";
export type SystemOneOutcome = 0 | 1 | "win" | "loss" | "flat" | "unknown";

const poolObservationEventSchema = z.strictObject({
  schemaVersion: z.literal(FLEET_TELEMETRY_SCHEMA_VERSION),
  type: z.literal("pool_observation"),
  category: z.literal("pool-intel"),
  timestampBucket: bucketTimestampSchema.optional(),
  venue: safeTokenSchema,
  poolAddress: poolAddressSchema,
  statsSource: z.enum(POOL_STATS_SOURCES),
  metrics: metricsSchema,
  forensicsFlags: forensicsFlagsSchema.optional(),
});

const rpcHealthEventSchema = z.strictObject({
  schemaVersion: z.literal(FLEET_TELEMETRY_SCHEMA_VERSION),
  type: z.literal("rpc_health"),
  category: z.literal("rpc-health"),
  timestampBucket: bucketTimestampSchema.optional(),
  endpointClass: z.enum(["helius", "triton", "public", "other"]),
  statusClass: z.enum(["429", "5xx", "timeout", "ok"]),
  latencyMsBucket: bucketLabelSchema,
  windowMin: z.number().int().min(1).max(1440),
});

const systemOneVerdictOutcomeEventSchema = z.strictObject({
  schemaVersion: z.literal(FLEET_TELEMETRY_SCHEMA_VERSION),
  type: z.literal("systemone_verdict_outcome"),
  category: z.literal("systemone-calibration"),
  timestampBucket: bucketTimestampSchema.optional(),
  model: safeTokenSchema,
  poolAddress: poolAddressSchema,
  question: z.enum(SYSTEMONE_QUESTIONS),
  probabilityBucket: bucketLabelSchema,
  outcome: z.union([z.literal(0), z.literal(1), z.enum(["win", "loss", "flat", "unknown"])]),
});

const usageEventSchema = z.strictObject({
  schemaVersion: z.literal(FLEET_TELEMETRY_SCHEMA_VERSION),
  type: z.literal("usage"),
  category: z.literal("usage"),
  timestampBucket: bucketTimestampSchema.optional(),
  version: z
    .string()
    .regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-z0-9.-]{1,32})?$/i, "unsafe version")
    .max(64),
  platform: z.enum(["linux", "darwin", "win32", "other"]),
  arch: z.enum(["x64", "arm64", "other"]),
  runtime: z.enum(["ts-bun", "blood"]),
  mode: z.enum(["paper", "live"]),
  activeVenues: z.number().int().min(0).max(32),
  activeLanes: z.number().int().min(0).max(64),
});

const fleetTelemetryEventSchema = z.discriminatedUnion("type", [
  poolObservationEventSchema,
  rpcHealthEventSchema,
  systemOneVerdictOutcomeEventSchema,
  usageEventSchema,
]);

export type PoolObservationEvent = z.infer<typeof poolObservationEventSchema>;
export type RpcHealthEvent = z.infer<typeof rpcHealthEventSchema>;
export type SystemOneVerdictOutcomeEvent = z.infer<typeof systemOneVerdictOutcomeEventSchema>;
export type UsageEvent = z.infer<typeof usageEventSchema>;
export type FleetTelemetryEvent =
  | PoolObservationEvent
  | RpcHealthEvent
  | SystemOneVerdictOutcomeEvent
  | UsageEvent;
export type FleetTelemetryEventType = FleetTelemetryEvent["type"];

export type FleetTelemetryValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<FleetTelemetryValue>
  | { readonly [key: string]: FleetTelemetryValue | undefined };

export interface FleetTelemetryValidationResult {
  readonly ok: boolean;
  readonly event: FleetTelemetryEvent | null;
  readonly error: string | null;
}

// ─── PII invariant validator ─────────────────────────────────────────────────

export class TelemetryPrivacyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelemetryPrivacyError";
  }
}

const FORBIDDEN_TELEMETRY_KEYS: ReadonlySet<string> = new Set([
  "wallet",
  "walletaddress",
  "walletpubkey",
  "privatekey",
  "seed",
  "seedphrase",
  "mnemonic",
  "passphrase",
  "password",
  "secret",
  "secretkey",
  "rpcurl",
  "rpcendpoint",
  "apiurl",
  "apikey",
  "accesstoken",
  "refreshtoken",
  "authorization",
  "bearer",
  "balance",
  "amountusd",
  "pnlusd",
  "equityusd",
  "depositedusd",
  "hostname",
  "host",
  "path",
  "filepath",
  "token",
  "url",
  "endpoint",
]);

const URL_PATTERN = /\b(?:https?|wss?|ftp|file|data):/i;
const SLASH_PATTERN = /[/\\]/;
const WINDOWS_DRIVE_PATTERN = /^[a-z]:/i;
const BEARER_PATTERN = /\bbearer\b/i;
const SECRET_ASSIGNMENT_PATTERN =
  /\b(?:api[-_]?key|access[-_]?token|auth(?:orization)?|secret|password|passwd|token)\s*[:=]/i;
const SECRET_QUERY_PATTERN = /[?&](?:key|token|api[-_]?key|secret|password)=/i;
const SECRET_PREFIX_PATTERN =
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|xox[abprs]|glpat|akia)[-_][a-z0-9_-]{4,}/i;
const DOMAIN_PATTERN =
  /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|xyz|dev|app|co|ai|gg|so|tv|me|info|cloud|workers|invalid)\b/i;
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/;
const LONG_BASE58_PATTERN = /[1-9A-HJ-NP-Za-km-z]{32,}/;
const LONG_HEX_PATTERN = /\b[0-9a-f]{32,}\b/i;
const OPAQUE_TOKEN_PATTERN = /[A-Za-z0-9_-]{32,}/;
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function normalizeTelemetryKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function assertTelemetryKeyAllowed(key: string, path: string): void {
  if (key === "poolAddress" || key === "installId") return;
  const normalized = normalizeTelemetryKey(key);
  if (FORBIDDEN_TELEMETRY_KEYS.has(normalized)) {
    throw new TelemetryPrivacyError(`forbidden telemetry key at ${path}`);
  }
}

const UNSAFE_TELEMETRY_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  URL_PATTERN,
  SLASH_PATTERN,
  WINDOWS_DRIVE_PATTERN,
  BEARER_PATTERN,
  SECRET_ASSIGNMENT_PATTERN,
  SECRET_QUERY_PATTERN,
  SECRET_PREFIX_PATTERN,
  DOMAIN_PATTERN,
  IPV4_PATTERN,
  LONG_BASE58_PATTERN,
  LONG_HEX_PATTERN,
  OPAQUE_TOKEN_PATTERN,
  UUID_PATTERN,
];

function assertSafeTelemetryString(value: string, path: string): void {
  if (
    value.length > 256 ||
    UNSAFE_TELEMETRY_VALUE_PATTERNS.some((pattern) => pattern.test(value))
  ) {
    throw new TelemetryPrivacyError(`unsafe telemetry value at ${path}`);
  }
}

function assertTelemetryStringFor(key: string | null, value: string, path: string): void {
  if (key === "poolAddress") {
    if (!SOLANA_PUBKEY_PATTERN.test(value)) {
      throw new TelemetryPrivacyError(`poolAddress must be a public Solana address at ${path}`);
    }
    return;
  }
  if (key === "installId") {
    if (!UUID_V4_PATTERN.test(value)) {
      throw new TelemetryPrivacyError(`installId must be a random UUIDv4 at ${path}`);
    }
    return;
  }
  assertSafeTelemetryString(value, path);
}

function walkTelemetryValue(value: FleetTelemetryValue, path: string, key: string | null): void {
  const valueTag = Object.prototype.toString.call(value);
  if (value === null || valueTag === "[object Boolean]") return;
  if (valueTag === "[object String]") {
    // SAFETY: the runtime String tag establishes the primitive-string branch of FleetTelemetryValue.
    assertTelemetryStringFor(key, value as string, path);
    return;
  }
  if (valueTag === "[object Number]") {
    if (!Number.isFinite(Number(value))) {
      throw new TelemetryPrivacyError(`non-finite telemetry number at ${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkTelemetryValue(item, `${path}[${String(index)}]`, null));
    return;
  }
  for (const [childKey, childValue] of Object.entries(value)) {
    if (childValue === undefined) continue;
    const childPath = `${path}.${childKey}`;
    assertTelemetryKeyAllowed(childKey, childPath);
    walkTelemetryValue(childValue, childPath, childKey);
  }
}

/** Fail-closed privacy invariant: throws on any PII/secret-shaped key or value. */
export function assertNoTelemetryPii(value: FleetTelemetryValue): void {
  walkTelemetryValue(value, "$", null);
}

function formatValidationError(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join(".") || "$"}: ${issue.message}`)
    .join("; ");
}

/** Fail-closed schema + privacy validator for fleet telemetry events. */
export function validateFleetTelemetryEvent(
  value: FleetTelemetryValue,
): FleetTelemetryValidationResult {
  const parsed = fleetTelemetryEventSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, event: null, error: formatValidationError(parsed.error) };
  }
  try {
    assertNoTelemetryPii(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : "privacy invariant violation";
    return { ok: false, event: null, error: message };
  }
  return { ok: true, event: parsed.data, error: null };
}

// ─── Event builders ──────────────────────────────────────────────────────────

export interface PoolObservationMetricsInput {
  readonly oorDurationSec: number;
  readonly exitImpactBps: number;
  readonly feeCaptureRatio: number;
  readonly binConcentration: number;
  readonly volumeAuthenticity: number;
}

export interface PoolObservationInput {
  readonly timestampMs?: number;
  readonly venue: string;
  readonly poolAddress: string;
  readonly statsSource: PoolObservationStatsSource;
  readonly metrics: PoolObservationMetricsInput;
  readonly forensicsFlags?: ReadonlyArray<string>;
}

export function buildPoolObservationEvent(input: PoolObservationInput): PoolObservationEvent {
  const timestampMs = input.timestampMs ?? Date.now();
  const candidate: FleetTelemetryValue = {
    schemaVersion: FLEET_TELEMETRY_SCHEMA_VERSION,
    type: "pool_observation",
    category: "pool-intel",
    timestampBucket: bucketTimestamp15m(timestampMs),
    venue: input.venue,
    poolAddress: input.poolAddress,
    statsSource: input.statsSource,
    metrics: {
      oorDurationSecBucket: bucketOorDurationSec(input.metrics.oorDurationSec),
      exitImpactBpsBucket: bucketExitImpactBps(input.metrics.exitImpactBps),
      feeCaptureRatioBucket: bucketFeeCaptureRatio(input.metrics.feeCaptureRatio),
      binConcentrationBucket: bucketBinConcentration(input.metrics.binConcentration),
      volumeAuthenticityBucket: bucketVolumeAuthenticity(input.metrics.volumeAuthenticity),
    },
    forensicsFlags: [...(input.forensicsFlags ?? [])],
  };
  const validation = validateFleetTelemetryEvent(candidate);
  if (!validation.ok || validation.event === null || validation.event.type !== "pool_observation") {
    throw new Error(`invalid pool_observation event: ${validation.error ?? "validation failed"}`);
  }
  return validation.event;
}

export interface RpcHealthInput {
  readonly timestampMs?: number;
  readonly endpointClass: RpcEndpointClass;
  readonly statusClass: RpcStatusClass;
  readonly latencyMs: number;
  readonly windowMin: number;
}

export function buildRpcHealthEvent(input: RpcHealthInput): RpcHealthEvent {
  const timestampMs = input.timestampMs ?? Date.now();
  const candidate: FleetTelemetryValue = {
    schemaVersion: FLEET_TELEMETRY_SCHEMA_VERSION,
    type: "rpc_health",
    category: "rpc-health",
    timestampBucket: bucketTimestamp15m(timestampMs),
    endpointClass: input.endpointClass,
    statusClass: input.statusClass,
    latencyMsBucket: bucketLatencyMs(input.latencyMs),
    windowMin: input.windowMin,
  };
  const validation = validateFleetTelemetryEvent(candidate);
  if (!validation.ok || validation.event === null || validation.event.type !== "rpc_health") {
    throw new Error(`invalid rpc_health event: ${validation.error ?? "validation failed"}`);
  }
  return validation.event;
}

export interface UsageEventInput {
  readonly timestampMs?: number;
  readonly version: string;
  readonly platform?: UsageEvent["platform"];
  readonly arch?: UsageEvent["arch"];
  readonly runtime?: UsageEvent["runtime"];
  readonly mode?: UsageEvent["mode"];
  readonly activeVenues?: number;
  readonly activeLanes?: number;
}

function normalizeUsagePlatform(value: string | undefined): UsageEvent["platform"] {
  return value === "linux" || value === "darwin" || value === "win32" ? value : "other";
}

function normalizeUsageArch(value: string | undefined): UsageEvent["arch"] {
  return value === "x64" || value === "arm64" ? value : "other";
}

function resolveUsageFields(input: UsageEventInput) {
  return {
    platform: input.platform ?? normalizeUsagePlatform(process.platform),
    arch: input.arch ?? normalizeUsageArch(process.arch),
    runtime: input.runtime ?? "ts-bun",
    mode: input.mode ?? "paper",
    activeVenues: input.activeVenues ?? 0,
    activeLanes: input.activeLanes ?? 0,
  };
}

export function buildUsageEvent(input: UsageEventInput): UsageEvent {
  const timestampMs = input.timestampMs ?? Date.now();
  const fields = resolveUsageFields(input);
  const candidate: FleetTelemetryValue = {
    schemaVersion: FLEET_TELEMETRY_SCHEMA_VERSION,
    type: "usage",
    category: "usage",
    timestampBucket: bucketTimestamp15m(timestampMs),
    version: input.version,
    platform: fields.platform,
    arch: fields.arch,
    runtime: fields.runtime,
    mode: fields.mode,
    activeVenues: fields.activeVenues,
    activeLanes: fields.activeLanes,
  };
  const validation = validateFleetTelemetryEvent(candidate);
  if (!validation.ok || validation.event === null || validation.event.type !== "usage") {
    throw new Error(`invalid usage event: ${validation.error ?? "validation failed"}`);
  }
  return validation.event;
}

export interface SystemOneVerdictOutcomeInput {
  readonly timestampMs?: number;
  readonly model: string;
  readonly poolAddress: string;
  readonly question: SystemOneTelemetryQuestion;
  readonly probability: number;
  readonly outcome: SystemOneOutcome;
}

export function buildSystemOneVerdictOutcomeEvent(
  input: SystemOneVerdictOutcomeInput,
): SystemOneVerdictOutcomeEvent {
  const timestampMs = input.timestampMs ?? Date.now();
  const candidate: FleetTelemetryValue = {
    schemaVersion: FLEET_TELEMETRY_SCHEMA_VERSION,
    type: "systemone_verdict_outcome",
    category: "systemone-calibration",
    timestampBucket: bucketTimestamp15m(timestampMs),
    model: input.model,
    poolAddress: input.poolAddress,
    question: input.question,
    probabilityBucket: bucketProbability(input.probability),
    outcome: input.outcome,
  };
  const validation = validateFleetTelemetryEvent(candidate);
  if (
    !validation.ok ||
    validation.event === null ||
    validation.event.type !== "systemone_verdict_outcome"
  ) {
    throw new Error(
      `invalid systemone_verdict_outcome event: ${validation.error ?? "validation failed"}`,
    );
  }
  return validation.event;
}

// ─── Local paths, consent & spool storage ────────────────────────────────────

function resolveStateDir(stateDir: string | undefined): string {
  return stateDir === undefined || stateDir.trim().length === 0
    ? getPrismUserConfigDir()
    : stateDir;
}

export function getTelemetryConsentPath(stateDir?: string): string {
  return join(resolveStateDir(stateDir), FLEET_TELEMETRY_CONSENT_FILE);
}

export function getTelemetrySpoolPath(stateDir?: string): string {
  return join(resolveStateDir(stateDir), FLEET_TELEMETRY_SPOOL_FILE);
}

function defaultCategories(): FleetTelemetryConsentCategories {
  return {
    usage: false,
    crashes: false,
    "pool-intel": false,
    "rpc-health": false,
    "systemone-calibration": false,
    "strategy-marketplace": false,
  };
}

function createFreshConsent(): FleetTelemetryConsent {
  return {
    schemaVersion: FLEET_TELEMETRY_CONSENT_SCHEMA_VERSION,
    consentVersion: FLEET_TELEMETRY_CONSENT_VERSION,
    installId: randomUUID(),
    categories: defaultCategories(),
    updatedAt: new Date().toISOString(),
    lastSentAt: null,
  };
}

const consentSchema = z.strictObject({
  schemaVersion: z.literal(FLEET_TELEMETRY_CONSENT_SCHEMA_VERSION),
  consentVersion: z.string().min(1).max(64),
  installId: z.string().regex(UUID_V4_PATTERN),
  categories: z.strictObject({
    usage: z.boolean(),
    crashes: z.boolean(),
    "pool-intel": z.boolean(),
    "rpc-health": z.boolean(),
    "systemone-calibration": z.boolean(),
    "strategy-marketplace": z.boolean(),
  }),
  updatedAt: z.string().min(1).max(64),
  lastSentAt: z.string().min(1).max(64).nullable(),
});

function enforceSecureFileMode(path: string): void {
  chmodSync(path, 0o600);
  const mode = statSync(path).mode & 0o777;
  if (mode !== 0o600) {
    throw new Error(`telemetry file mode is ${mode.toString(8)}, expected 600`);
  }
}

function writeSecureAtomic(path: string, content: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tempPath = join(
    directory,
    `.${basename(path)}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tempPath, content, { mode: 0o600 });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, path);
    enforceSecureFileMode(path);
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // best-effort temp cleanup only
    }
    throw error instanceof Error ? error : new Error(String(error));
  }
}

function writeConsent(stateDir: string | undefined, consent: FleetTelemetryConsent): void {
  writeSecureAtomic(getTelemetryConsentPath(stateDir), `${JSON.stringify(consent, null, 2)}\n`);
}

function readTelemetryConsentOrNull(stateDir: string | undefined): FleetTelemetryConsent | null {
  try {
    const path = getTelemetryConsentPath(stateDir);
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf8");
    // SAFETY: JSON.parse output is immediately re-validated by the strict zod consent schema below.
    const parsed = consentSchema.safeParse(JSON.parse(raw) as FleetTelemetryValue);
    if (!parsed.success) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

function ensureTelemetryConsent(stateDir: string | undefined): FleetTelemetryConsent {
  const existing = readTelemetryConsentOrNull(stateDir);
  if (existing !== null) return existing;
  const fresh = createFreshConsent();
  writeConsent(stateDir, fresh);
  return fresh;
}

export function getTelemetryConsent(stateDir?: string): FleetTelemetryConsent {
  return ensureTelemetryConsent(stateDir);
}

/** Read the stored consent without creating the file (fail-closed null). */
export function readTelemetryConsent(stateDir?: string): FleetTelemetryConsent | null {
  return readTelemetryConsentOrNull(stateDir);
}

function assertTelemetryCategory(category: FleetTelemetryCategory): void {
  for (const known of FLEET_TELEMETRY_CATEGORIES) {
    if (known === category) return;
  }
  throw new Error(`unknown telemetry category: ${String(category)}`);
}

function parseSpoolEventLine(line: string): FleetTelemetryEvent | null {
  try {
    // SAFETY: JSON.parse output is immediately validated fail-closed by validateFleetTelemetryEvent.
    const parsed = JSON.parse(line) as FleetTelemetryValue;
    const result = validateFleetTelemetryEvent(parsed);
    return result.ok ? result.event : null;
  } catch {
    return null;
  }
}

interface SpoolSnapshot {
  readonly lines: ReadonlyArray<string>;
  readonly corruptLines: number;
  readonly bytes: number;
}

function readSpoolSnapshotPath(path: string): SpoolSnapshot {
  try {
    if (!existsSync(path)) return { lines: [], corruptLines: 0, bytes: 0 };
    const raw = readFileSync(path, "utf8");
    const bytes = Buffer.byteLength(raw, "utf8");
    const validLines: string[] = [];
    let corruptLines = 0;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      if (parseSpoolEventLine(line) !== null) validLines.push(line);
      else corruptLines += 1;
    }
    return { lines: validLines, corruptLines, bytes };
  } catch {
    return { lines: [], corruptLines: 0, bytes: 0 };
  }
}

function readSpoolSnapshot(stateDir: string | undefined): SpoolSnapshot {
  return readSpoolSnapshotPath(getTelemetrySpoolPath(stateDir));
}

interface SpoolAppendState {
  lines: number;
  appendedSinceCompaction: number;
  size: number;
}

const spoolAppendStates = new Map<string, SpoolAppendState>();

function invalidateSpoolAppendState(path: string): void {
  spoolAppendStates.delete(path);
}

function countSpoolFileLines(path: string) {
  const raw = readFileSync(path, "utf8");
  let lines = 0;
  for (const rawLine of raw.split(/\r?\n/)) {
    if (rawLine.trim().length > 0) lines += 1;
  }
  return { lines, size: Buffer.byteLength(raw, "utf8") };
}

function loadSpoolAppendState(path: string): SpoolAppendState {
  const cached = spoolAppendStates.get(path);
  if (cached !== undefined) {
    try {
      if (statSync(path).size === cached.size) return cached;
    } catch {
      // missing/unreadable spool: fall through to a fresh recount
    }
    spoolAppendStates.delete(path);
  }
  let counted = { lines: 0, size: 0 };
  try {
    counted = countSpoolFileLines(path);
  } catch {
    counted = { lines: 0, size: 0 };
  }
  const state: SpoolAppendState = {
    lines: counted.lines,
    appendedSinceCompaction: 0,
    size: counted.size,
  };
  spoolAppendStates.set(path, state);
  return state;
}

function appendSpoolLine(path: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const state = loadSpoolAppendState(path);
  const fd = openSync(path, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_APPEND, 0o600);
  try {
    fchmodSync(fd, 0o600);
    const sizeBefore = fstatSync(fd).size;
    let prefix = "";
    if (sizeBefore > 0) {
      const lastByte = Buffer.alloc(1);
      readSync(fd, lastByte, 0, 1, sizeBefore - 1);
      if (lastByte[0] !== 0x0a) prefix = "\n";
    }
    const payload = Buffer.from(`${prefix}${line}\n`, "utf8");
    let written = 0;
    while (written < payload.length) {
      written += writeSync(fd, payload, written, payload.length - written);
    }
    state.size = fstatSync(fd).size;
  } finally {
    closeSync(fd);
  }
  state.lines += 1;
  state.appendedSinceCompaction += 1;
}

function shouldCompactSpool(state: SpoolAppendState, maxEntries: number): boolean {
  return state.appendedSinceCompaction >= maxEntries || state.lines > maxEntries * 2;
}

function compactSpoolFile(path: string, maxEntries: number): boolean {
  const snapshot = readSpoolSnapshotPath(path);
  const kept =
    snapshot.lines.length > maxEntries
      ? snapshot.lines.slice(snapshot.lines.length - maxEntries)
      : snapshot.lines;
  try {
    if (kept.length === 0) {
      if (existsSync(path)) unlinkSync(path);
      invalidateSpoolAppendState(path);
      return true;
    }
    const content = `${kept.join("\n")}\n`;
    writeSecureAtomic(path, content);
    spoolAppendStates.set(path, {
      lines: kept.length,
      appendedSinceCompaction: 0,
      size: Buffer.byteLength(content, "utf8"),
    });
    return true;
  } catch {
    return false;
  }
}

interface SpoolWriteResult {
  readonly ok: boolean;
  readonly error?: string;
}

function writeSpoolLines(
  stateDir: string | undefined,
  lines: ReadonlyArray<string>,
): SpoolWriteResult {
  const path = getTelemetrySpoolPath(stateDir);
  try {
    if (lines.length === 0) {
      if (existsSync(path)) unlinkSync(path);
      invalidateSpoolAppendState(path);
      return { ok: true };
    }
    writeSecureAtomic(path, `${lines.join("\n")}\n`);
    invalidateSpoolAppendState(path);
    return { ok: true };
  } catch (error) {
    // Local spool writes never throw into callers, but failures are reported to them.
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

interface SpoolPurgeResult {
  readonly removedEntries: number;
  readonly remaining: number;
  readonly droppedCorruptLines: number;
  readonly spoolApplied: boolean;
  readonly error?: string;
}

function withTelemetryError<T extends object>(
  value: T,
  error: string | undefined,
): T & { readonly error?: string } {
  return error === undefined ? value : { ...value, error };
}

function purgeSpoolForCategory(
  stateDir: string | undefined,
  category: FleetTelemetryCategory,
): SpoolPurgeResult {
  const snapshot = readSpoolSnapshot(stateDir);
  const kept: string[] = [];
  let removed = 0;
  for (const line of snapshot.lines) {
    const event = parseSpoolEventLine(line);
    if (event !== null && event.category === category) {
      removed += 1;
    } else {
      kept.push(line);
    }
  }
  const droppedCorruptLines = snapshot.corruptLines;
  if (removed === 0 && droppedCorruptLines === 0) {
    return {
      removedEntries: 0,
      remaining: kept.length,
      droppedCorruptLines: 0,
      spoolApplied: true,
    };
  }
  const write = writeSpoolLines(stateDir, kept);
  if (!write.ok) {
    return withTelemetryError(
      {
        removedEntries: 0,
        remaining: snapshot.lines.length,
        droppedCorruptLines: 0,
        spoolApplied: false,
      },
      write.error,
    );
  }
  return {
    removedEntries: removed,
    remaining: kept.length,
    droppedCorruptLines,
    spoolApplied: true,
  };
}

// ─── Effective opt-in gate ───────────────────────────────────────────────────

export function isFleetTelemetryMasterEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[FLEET_TELEMETRY_MASTER_ENV] ?? "";
  return ["1", "true", "yes", "on", "y"].includes(raw.trim().toLowerCase());
}

export function isFleetTelemetryEnabledForCategory(
  stateDir: string | undefined,
  category: FleetTelemetryCategory,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (!isFleetTelemetryMasterEnabled(env)) return false;
  const consent = readTelemetryConsentOrNull(stateDir);
  return consent !== null && consent.categories[category] === true;
}

// ─── Consent mutations + spool API ───────────────────────────────────────────

export interface FleetTelemetryDisableResult {
  readonly consent: FleetTelemetryConsent;
  readonly disabledCategories: ReadonlyArray<FleetTelemetryCategory>;
  readonly removedEntries: number;
  readonly spoolWiped: boolean;
  readonly spoolApplied: boolean;
  readonly droppedCorruptLines: number;
  readonly error?: string;
}

export function setTelemetryCategoryConsent(
  stateDir: string | undefined,
  category: FleetTelemetryCategory,
  enabled: boolean,
): FleetTelemetryConsent {
  assertTelemetryCategory(category);
  const consent = ensureTelemetryConsent(stateDir);
  const next: FleetTelemetryConsent = {
    ...consent,
    categories: { ...consent.categories, [category]: enabled },
    updatedAt: new Date().toISOString(),
  };
  writeConsent(stateDir, next);
  if (!enabled) purgeSpoolForCategory(stateDir, category);
  return next;
}

export function enableTelemetryCategory(
  stateDir: string | undefined,
  category: FleetTelemetryCategory,
): FleetTelemetryConsent {
  return setTelemetryCategoryConsent(stateDir, category, true);
}

function disableAllTelemetrySpool(
  stateDir: string | undefined,
  consent: FleetTelemetryConsent,
  targets: ReadonlyArray<FleetTelemetryCategory>,
  consentError: string | undefined,
): FleetTelemetryDisableResult {
  const before = readSpoolSnapshot(stateDir);
  const write = writeSpoolLines(stateDir, []);
  if (!write.ok) {
    return withTelemetryError(
      {
        consent,
        disabledCategories: targets,
        removedEntries: 0,
        spoolWiped: false,
        spoolApplied: false,
        droppedCorruptLines: 0,
      },
      write.error ?? consentError,
    );
  }
  return withTelemetryError(
    {
      consent,
      disabledCategories: targets,
      removedEntries: before.lines.length,
      spoolWiped: true,
      spoolApplied: true,
      droppedCorruptLines: before.corruptLines,
    },
    consentError,
  );
}

function disableCategoryTelemetrySpool(
  stateDir: string | undefined,
  category: FleetTelemetryCategory,
  consent: FleetTelemetryConsent,
  targets: ReadonlyArray<FleetTelemetryCategory>,
  consentError: string | undefined,
): FleetTelemetryDisableResult {
  const purged = purgeSpoolForCategory(stateDir, category);
  return withTelemetryError(
    {
      consent,
      disabledCategories: targets,
      removedEntries: purged.removedEntries,
      spoolWiped: false,
      spoolApplied: purged.spoolApplied,
      droppedCorruptLines: purged.droppedCorruptLines,
    },
    purged.error ?? consentError,
  );
}

export function disableTelemetry(
  stateDir?: string,
  category?: FleetTelemetryCategory,
): FleetTelemetryDisableResult {
  if (category !== undefined) assertTelemetryCategory(category);
  const consent = ensureTelemetryConsent(stateDir);
  const targets: ReadonlyArray<FleetTelemetryCategory> =
    category === undefined ? [...FLEET_TELEMETRY_CATEGORIES] : [category];
  const categories: Record<FleetTelemetryCategory, boolean> = { ...consent.categories };
  for (const target of targets) categories[target] = false;
  const next: FleetTelemetryConsent = {
    ...consent,
    categories,
    updatedAt: new Date().toISOString(),
  };
  let consentError: string | undefined;
  try {
    writeConsent(stateDir, next);
  } catch (error) {
    consentError = error instanceof Error ? error.message : String(error);
  }
  if (category === undefined) {
    return disableAllTelemetrySpool(stateDir, next, targets, consentError);
  }
  return disableCategoryTelemetrySpool(stateDir, category, next, targets, consentError);
}

export function rotateInstallId(stateDir?: string): FleetTelemetryConsent {
  const existing = readTelemetryConsentOrNull(stateDir) ?? createFreshConsent();
  const next: FleetTelemetryConsent = {
    ...existing,
    installId: randomUUID(),
    updatedAt: new Date().toISOString(),
  };
  writeConsent(stateDir, next);
  return next;
}

function normalizeSpoolMaxEntries(maxEntries: number | undefined): number {
  if (maxEntries === undefined) return FLEET_TELEMETRY_DEFAULT_MAX_ENTRIES;
  if (!Number.isFinite(maxEntries) || maxEntries < 1) {
    return FLEET_TELEMETRY_DEFAULT_MAX_ENTRIES;
  }
  return Math.min(10_000, Math.floor(maxEntries));
}

export interface FleetTelemetryEnqueueOptions {
  readonly maxEntries?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Validate + privacy-check + enqueue one event into the local spool.
 * Silent no-op (returns false) unless the master env opt-in AND the event's
 * category consent are both active; never throws into callers.
 */
export function enqueueTelemetryEvent(
  stateDir: string | undefined,
  event: FleetTelemetryValue,
  options: FleetTelemetryEnqueueOptions = {},
): boolean {
  try {
    const validation = validateFleetTelemetryEvent(event);
    if (!validation.ok || validation.event === null) return false;
    const normalized = validation.event;
    const env = options.env ?? process.env;
    if (!isFleetTelemetryEnabledForCategory(stateDir, normalized.category, env)) return false;
    const maxEntries = normalizeSpoolMaxEntries(options.maxEntries);
    const path = getTelemetrySpoolPath(stateDir);
    appendSpoolLine(path, JSON.stringify(normalized));
    const state = spoolAppendStates.get(path);
    if (state !== undefined && shouldCompactSpool(state, maxEntries)) {
      compactSpoolFile(path, maxEntries);
    }
    return true;
  } catch {
    return false;
  }
}

export function exportTelemetrySpool(stateDir?: string): ReadonlyArray<string> {
  return readSpoolSnapshot(stateDir).lines;
}

const FLEET_TELEMETRY_ENDPOINT_ENV = "PRISM_TELEMETRY_ENDPOINT";
const FLEET_TELEMETRY_UPLOAD_TIMEOUT_MS = 10_000;
const FLEET_TELEMETRY_MAX_UPLOAD_EVENTS = 200;

function trimEndpointToNull(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  return trimmed.length === 0 ? null : trimmed;
}

function secureEndpointOrNull(raw: string): string | null {
  return isSecureEndpointUrl(raw) ? raw.replace(/\/+$/, "") : null;
}

/**
 * Resolve the opt-in fleet upload endpoint. Explicit `PRISM_TELEMETRY_ENDPOINT`
 * wins; otherwise an explicit `PRISM_API_URL` derives `/v1/telemetry/fleet`.
 * Empty or insecure URLs resolve to null (local-only mode).
 */
function resolveTelemetryUploadEndpoint(
  env: Readonly<Record<string, string | undefined>> = process.env,
  explicitEndpoint?: string,
): string | null {
  const explicit = trimEndpointToNull(explicitEndpoint);
  if (explicit !== null) return secureEndpointOrNull(explicit);
  const configured = trimEndpointToNull(env[FLEET_TELEMETRY_ENDPOINT_ENV]);
  if (configured !== null) return secureEndpointOrNull(configured);
  const apiUrl = trimEndpointToNull(env.PRISM_API_URL);
  if (apiUrl === null) return null;
  return secureEndpointOrNull(`${apiUrl.replace(/\/+$/, "")}/v1/telemetry/fleet`);
}

function updateLastSentAt(stateDir: string | undefined, sentAt: string): void {
  const consent = readTelemetryConsentOrNull(stateDir);
  if (consent === null) return;
  writeConsent(stateDir, { ...consent, lastSentAt: sentAt });
}

export interface TelemetryUploadResult {
  readonly ok: boolean;
  readonly skipped: boolean;
  readonly reason?: string;
  readonly endpoint?: string;
  readonly uploaded: number;
  readonly remaining: number;
  readonly status?: number;
  readonly error?: string;
}

type TelemetryFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface TelemetryUploadOptions {
  readonly endpoint?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: TelemetryFetchLike;
  readonly timeoutMs?: number;
}

function uploadSkipReason(
  env: Readonly<Record<string, string | undefined>>,
  endpoint: string | null,
): string | null {
  if (!isFleetTelemetryMasterEnabled(env)) return "master_opt_in_off";
  if (endpoint === null) return "no_secure_endpoint";
  return null;
}

function parseSpoolEvents(lines: ReadonlyArray<string>): FleetTelemetryEvent[] {
  const events: FleetTelemetryEvent[] = [];
  for (const line of lines) {
    const event = parseSpoolEventLine(line);
    if (event !== null) events.push(event);
  }
  return events;
}

function postTelemetryBatch(
  endpoint: string,
  stateDir: string | undefined,
  batch: ReadonlyArray<FleetTelemetryEvent>,
  options: TelemetryUploadOptions,
): Promise<Response> {
  const consent = readTelemetryConsentOrNull(stateDir) ?? ensureTelemetryConsent(stateDir);
  const payload = {
    schemaVersion: FLEET_TELEMETRY_SCHEMA_VERSION,
    consentVersion: consent.consentVersion,
    installId: consent.installId,
    events: batch,
  };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  return fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(options.timeoutMs ?? FLEET_TELEMETRY_UPLOAD_TIMEOUT_MS),
  });
}

function applyUploadSuccess(
  stateDir: string | undefined,
  endpoint: string,
  batchLength: number,
  snapshotLines: ReadonlyArray<string>,
  responseStatus: number,
): TelemetryUploadResult {
  const remainingLines = snapshotLines.slice(batchLength);
  const write = writeSpoolLines(stateDir, remainingLines);
  if (write.ok) updateLastSentAt(stateDir, new Date().toISOString());
  return {
    ok: true,
    skipped: false,
    endpoint,
    uploaded: batchLength,
    remaining: write.ok ? remainingLines.length : snapshotLines.length,
    status: responseStatus,
  };
}

function buildUploadFailure(
  base: TelemetryUploadResult,
  endpoint: string | null,
  message: string,
): TelemetryUploadResult {
  const failure: TelemetryUploadResult = {
    ...base,
    skipped: false,
    error: message,
  };
  return endpoint === null ? failure : { ...failure, endpoint };
}

/**
 * Opt-in spool upload. Strictly fail-open: returns `{ ok:false, skipped:true }`
 * when master consent is off or no secure endpoint is configured, and never
 * throws on network/parse failures. The local spool is only trimmed after a
 * 2xx response, so a failed upload loses nothing.
 */
export async function uploadTelemetrySpool(
  stateDir?: string,
  options: TelemetryUploadOptions = {},
): Promise<TelemetryUploadResult> {
  const env = options.env ?? process.env;
  const endpoint = resolveTelemetryUploadEndpoint(env, options.endpoint);
  const snapshot = readSpoolSnapshot(stateDir);
  const base: TelemetryUploadResult = {
    ok: false,
    skipped: true,
    uploaded: 0,
    remaining: snapshot.lines.length,
  };
  try {
    const skipReason = uploadSkipReason(env, endpoint);
    if (skipReason !== null) return { ...base, reason: skipReason };
    if (endpoint === null) return { ...base, reason: "no_secure_endpoint" };
    const events = parseSpoolEvents(snapshot.lines);
    if (events.length === 0) {
      return { ...base, ok: true, skipped: false, endpoint, reason: "spool_empty" };
    }
    const batch = events.slice(0, FLEET_TELEMETRY_MAX_UPLOAD_EVENTS);
    const response = await postTelemetryBatch(endpoint, stateDir, batch, options);
    if (!response.ok) {
      return {
        ...base,
        skipped: false,
        endpoint,
        remaining: snapshot.lines.length,
        status: response.status,
        error: `upload failed: HTTP ${response.status}`,
      };
    }
    return applyUploadSuccess(stateDir, endpoint, batch.length, snapshot.lines, response.status);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return buildUploadFailure(base, endpoint, message);
  }
}

export interface FleetTelemetryPreviewOptions {
  readonly nowMs?: number;
  readonly includeSampleIfEmpty?: boolean;
}

export interface FleetTelemetryPreviewPayload {
  readonly schemaVersion: 1;
  readonly consentVersion: string;
  readonly installId: string;
  readonly generatedAtBucket: string;
  readonly source: "spool" | "sample";
  readonly networkUploadEnabled: false;
  readonly events: ReadonlyArray<FleetTelemetryEvent>;
}

const SAMPLE_POOL_ADDRESS = "11111111111111111111111111111111";

function buildSampleTelemetryEvents(nowMs: number): ReadonlyArray<FleetTelemetryEvent> {
  return [
    buildPoolObservationEvent({
      timestampMs: nowMs,
      venue: "meteora-dlmm",
      poolAddress: SAMPLE_POOL_ADDRESS,
      statsSource: "datapi",
      metrics: {
        oorDurationSec: 420,
        exitImpactBps: 25,
        feeCaptureRatio: 1.2,
        binConcentration: 0.22,
        volumeAuthenticity: 0.82,
      },
      forensicsFlags: ["oor", "low-fee-il"],
    }),
    buildRpcHealthEvent({
      timestampMs: nowMs,
      endpointClass: "public",
      statusClass: "429",
      latencyMs: 320,
      windowMin: 15,
    }),
    buildSystemOneVerdictOutcomeEvent({
      timestampMs: nowMs,
      model: "clef-2",
      poolAddress: SAMPLE_POOL_ADDRESS,
      question: "drain_risk",
      probability: 0.42,
      outcome: "win",
    }),
    buildUsageEvent({
      timestampMs: nowMs,
      version: "0.0.0",
      platform: "linux",
      arch: "x64",
      runtime: "ts-bun",
      mode: "paper",
      activeVenues: 1,
      activeLanes: 1,
    }),
  ];
}

/** Preview the exact local payload (spool or representative sample); works before consent. */
export function previewTelemetryPayload(
  stateDir?: string,
  options: FleetTelemetryPreviewOptions = {},
): FleetTelemetryPreviewPayload {
  const consent = ensureTelemetryConsent(stateDir);
  const nowMs = options.nowMs ?? Date.now();
  const spoolEvents = readSpoolSnapshot(stateDir)
    .lines.map(parseSpoolEventLine)
    .filter((event): event is FleetTelemetryEvent => event !== null);
  const useSample = spoolEvents.length === 0 && options.includeSampleIfEmpty !== false;
  return {
    schemaVersion: FLEET_TELEMETRY_SCHEMA_VERSION,
    consentVersion: consent.consentVersion,
    installId: consent.installId,
    generatedAtBucket: bucketTimestamp15m(nowMs),
    source: useSample ? "sample" : "spool",
    networkUploadEnabled: false,
    events: useSample ? buildSampleTelemetryEvents(nowMs) : spoolEvents,
  };
}

export interface FleetTelemetryStatus {
  readonly schemaVersion: 1;
  readonly masterEnabled: boolean;
  readonly masterEnvVar: string;
  readonly consentVersion: string;
  readonly installId: string;
  readonly categories: FleetTelemetryConsentCategories;
  readonly enabledCategories: ReadonlyArray<FleetTelemetryCategory>;
  readonly effectiveCategories: FleetTelemetryConsentCategories;
  readonly spoolCount: number;
  readonly spoolBytes: number;
  readonly spoolPath: string;
  readonly consentPath: string;
  readonly updatedAt: string;
  readonly lastSentAt: string | null;
  readonly networkUploadEnabled: boolean;
  readonly localOnly: boolean;
  readonly uploadMode: "local-only" | "opt-in-upload";
}

export function getTelemetryStatus(
  stateDir?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): FleetTelemetryStatus {
  const consent = ensureTelemetryConsent(stateDir);
  const masterEnabled = isFleetTelemetryMasterEnabled(env);
  const snapshot = readSpoolSnapshot(stateDir);
  const uploadEndpoint = resolveTelemetryUploadEndpoint(env);
  const categories: Record<FleetTelemetryCategory, boolean> = { ...consent.categories };
  const effectiveCategories: Record<FleetTelemetryCategory, boolean> = {
    usage: masterEnabled && categories.usage,
    crashes: masterEnabled && categories.crashes,
    "pool-intel": masterEnabled && categories["pool-intel"],
    "rpc-health": masterEnabled && categories["rpc-health"],
    "systemone-calibration": masterEnabled && categories["systemone-calibration"],
    "strategy-marketplace": masterEnabled && categories["strategy-marketplace"],
  };
  return {
    schemaVersion: FLEET_TELEMETRY_SCHEMA_VERSION,
    masterEnabled,
    masterEnvVar: FLEET_TELEMETRY_MASTER_ENV,
    consentVersion: consent.consentVersion,
    installId: consent.installId,
    categories,
    enabledCategories: FLEET_TELEMETRY_CATEGORIES.filter((category) => categories[category]),
    effectiveCategories,
    spoolCount: snapshot.lines.length,
    spoolBytes: snapshot.bytes,
    spoolPath: getTelemetrySpoolPath(stateDir),
    consentPath: getTelemetryConsentPath(stateDir),
    updatedAt: consent.updatedAt,
    lastSentAt: consent.lastSentAt,
    networkUploadEnabled: uploadEndpoint !== null,
    localOnly: uploadEndpoint === null,
    uploadMode: uploadEndpoint === null ? "local-only" : "opt-in-upload",
  };
}
