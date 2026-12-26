import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { DbApi } from "./contracts/db.js";
import type { JupiterV2RouteDecision } from "./jupiter-v2-route.js";
import type { JupiterV2Router } from "./jupiter-v2-schemas.js";

/**
 * Persistent, bounded Swap V2 shadow A/B evidence ledger.
 *
 * Every detached shadow comparison appends one compact, secrets-free JSON
 * entry into the existing `metadata` table (no SQLite migration). The store is
 * bounded to the newest `JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES` entries plus
 * fixed running counters, so repeated shadow probes can never grow the
 * metadata row without bound. This module has zero execution authority: it
 * only feeds the read-only promotion-gate report.
 */

export const JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD = "jupiter_swap_v2_shadow_evidence";
const JUPITER_V2_SHADOW_EVIDENCE_VERSION = 1;
export const JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES = 300;
export const JUPITER_V2_SHADOW_EVIDENCE_MAX_COUNT_KEYS = 32;
const MAX_LABEL_LENGTH = 64;
const MAX_VIOLATION_CODES = 8;
const MAX_ATOMIC_STRING_LENGTH = 80;
const ATOMIC_STRING_RE = /^\d+$/;
const ROUTERS: ReadonlyArray<JupiterV2Router> = ["metis", "jupiterz", "dflow", "okx"];

/** Bounded label→count map persisted in the evidence store. */
interface JupiterV2CountMap {
  [key: string]: number;
}

export interface JupiterV2ShadowEvidenceEntry {
  readonly at: number;
  readonly router: JupiterV2Router | null;
  readonly decision: JupiterV2RouteDecision;
  readonly v2NetOutAtomic: string;
  readonly v1NetOutAtomic: string;
  readonly deltaBps: number | null;
  readonly priorityFeeLamports: number;
  readonly invariantOk: boolean;
  /** True when a V2 quote was obtained and local transaction verification ran. */
  readonly verified: boolean;
  readonly violationCodes: ReadonlyArray<string>;
  readonly fallbackReason: string | null;
  readonly latencyMs: number;
}

export interface JupiterV2ShadowEvidenceCounters {
  readonly totalRecorded: number;
  readonly v2: number;
  readonly v1: number;
  readonly fallbackV1: number;
  /** Comparisons where local V2 verification ran on a returned quote. */
  readonly verified: number;
  /** Verified quotes whose local invariant verification failed. */
  readonly invariantFailures: number;
}

export interface JupiterV2ShadowEvidenceStore {
  readonly version: 1;
  readonly updatedAtMs: number | null;
  readonly counters: JupiterV2ShadowEvidenceCounters;
  readonly fallbackReasons: JupiterV2CountMap;
  readonly routerCounts: JupiterV2CountMap;
  readonly entries: ReadonlyArray<JupiterV2ShadowEvidenceEntry>;
}

export type JupiterV2ShadowEvidenceParseStatus = "missing" | "valid" | "invalid";

export interface JupiterV2ShadowEvidenceParseResult {
  readonly store: JupiterV2ShadowEvidenceStore;
  readonly status: JupiterV2ShadowEvidenceParseStatus;
  readonly droppedEntries: number;
}

export interface JupiterV2ShadowComparisonOutcome {
  readonly atMs: number;
  readonly router: JupiterV2Router | null;
  readonly decision: JupiterV2RouteDecision;
  readonly v2NetOutAtomic: bigint;
  readonly v1NetOutAtomic: bigint;
  readonly deltaBps: number | null;
  readonly priorityFeeLamports: number;
  readonly invariantOk: boolean;
  readonly verified: boolean;
  readonly violationCodes: ReadonlyArray<string>;
  readonly fallbackReason: string | null;
  readonly latencyMs: number;
}

/** Injectable sink used by `runJupiterV2ShadowComparison` (fail-open). */
export type JupiterV2ShadowEvidenceRecorder = (
  entry: JupiterV2ShadowEvidenceEntry,
) => void | Promise<void>;

const AtomicStringSchema = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter(
      (value: string) =>
        value.length > 0 &&
        value.length <= MAX_ATOMIC_STRING_LENGTH &&
        ATOMIC_STRING_RE.test(value),
      { message: "expected a bounded digit-only atomic amount string" },
    ),
  ),
);

const NonNegativeFiniteSchema = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

const EvidenceEntrySchema = Schema.Struct({
  at: Schema.Finite.pipe(Schema.check(Schema.isGreaterThan(0))),
  router: Schema.NullOr(Schema.Literals(["metis", "jupiterz", "dflow", "okx"])),
  decision: Schema.Literals(["v2", "v1", "fallback-v1"]),
  v2NetOutAtomic: AtomicStringSchema,
  v1NetOutAtomic: AtomicStringSchema,
  deltaBps: Schema.NullOr(Schema.Finite),
  priorityFeeLamports: NonNegativeFiniteSchema,
  invariantOk: Schema.Boolean,
  verified: Schema.Boolean,
  violationCodes: Schema.Array(Schema.String),
  fallbackReason: Schema.NullOr(Schema.String),
  latencyMs: NonNegativeFiniteSchema,
});
type DecodedEvidenceEntry = Schema.Schema.Type<typeof EvidenceEntrySchema>;

const CounterInputSchema = Schema.Struct({
  totalRecorded: Schema.optional(Schema.Finite),
  v2: Schema.optional(Schema.Finite),
  v1: Schema.optional(Schema.Finite),
  fallbackV1: Schema.optional(Schema.Finite),
  verified: Schema.optional(Schema.Finite),
  invariantFailures: Schema.optional(Schema.Finite),
});

const StoreEnvelopeSchema = Schema.Struct({
  version: Schema.Finite,
  updatedAtMs: Schema.optional(Schema.NullOr(Schema.Finite)),
  counters: Schema.optional(CounterInputSchema),
  fallbackReasons: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
  routerCounts: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
  entries: Schema.Array(Schema.Unknown),
});
const StoreEnvelopeJsonSchema = Schema.fromJsonString(StoreEnvelopeSchema);
type JupiterV2StoreEnvelope = Schema.Schema.Type<typeof StoreEnvelopeSchema>;

function sanitizeViolationCodes(codes: ReadonlyArray<string>): string[] {
  const sanitized: string[] = [];
  for (const candidate of codes) {
    const label = candidate.trim().slice(0, MAX_LABEL_LENGTH);
    if (label.length === 0 || sanitized.includes(label)) continue;
    sanitized.push(label);
    if (sanitized.length >= MAX_VIOLATION_CODES) break;
  }
  return sanitized;
}

function normalizeOptionalLabel(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed.slice(0, MAX_LABEL_LENGTH);
}

function normalizeDecodedEntry(decoded: DecodedEvidenceEntry): JupiterV2ShadowEvidenceEntry {
  return {
    at: decoded.at,
    router: decoded.router,
    decision: decoded.decision,
    v2NetOutAtomic: decoded.v2NetOutAtomic,
    v1NetOutAtomic: decoded.v1NetOutAtomic,
    deltaBps: decoded.deltaBps,
    priorityFeeLamports: Math.floor(decoded.priorityFeeLamports),
    invariantOk: decoded.invariantOk,
    verified: decoded.verified,
    violationCodes: sanitizeViolationCodes(decoded.violationCodes),
    fallbackReason: normalizeOptionalLabel(decoded.fallbackReason),
    latencyMs: Math.max(0, decoded.latencyMs),
  };
}

function emptyCounters(): JupiterV2ShadowEvidenceCounters {
  return {
    totalRecorded: 0,
    v2: 0,
    v1: 0,
    fallbackV1: 0,
    verified: 0,
    invariantFailures: 0,
  };
}

export function emptyJupiterV2ShadowEvidenceStore(): JupiterV2ShadowEvidenceStore {
  return {
    version: JUPITER_V2_SHADOW_EVIDENCE_VERSION,
    updatedAtMs: null,
    counters: emptyCounters(),
    fallbackReasons: {},
    routerCounts: {},
    entries: [],
  };
}

function counterValue(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function parseCounters(value: JupiterV2StoreEnvelope["counters"]): JupiterV2ShadowEvidenceCounters {
  if (value === undefined) return emptyCounters();
  return {
    totalRecorded: counterValue(value.totalRecorded),
    v2: counterValue(value.v2),
    v1: counterValue(value.v1),
    fallbackV1: counterValue(value.fallbackV1),
    verified: counterValue(value.verified),
    invariantFailures: counterValue(value.invariantFailures),
  };
}

function boundedCountsRecord(
  value: Readonly<Record<string, number>> | undefined,
  keyFilter?: (key: string) => boolean,
): JupiterV2CountMap {
  if (value === undefined) return {};
  const pairs = Object.entries(value)
    .map(([rawKey, count]) => [rawKey.trim().slice(0, MAX_LABEL_LENGTH), count] as const)
    .filter(
      ([key, count]) =>
        key.length > 0 &&
        Number.isFinite(count) &&
        count >= 0 &&
        (keyFilter === undefined || keyFilter(key)),
    )
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, JUPITER_V2_SHADOW_EVIDENCE_MAX_COUNT_KEYS);
  const out: JupiterV2CountMap = {};
  for (const [key, count] of pairs) out[key] = Math.floor(count);
  return out;
}

function isRouterKey(key: string): boolean {
  return ROUTERS.some((router) => router === key);
}

function incrementBoundedCount(counts: JupiterV2CountMap, key: string): JupiterV2CountMap {
  const next: JupiterV2CountMap = { ...counts };
  next[key] = (next[key] ?? 0) + 1;
  if (Object.keys(next).length <= JUPITER_V2_SHADOW_EVIDENCE_MAX_COUNT_KEYS) return next;
  const bounded = boundedCountsRecord(next);
  if (bounded[key] === undefined) {
    const dropKey = Object.keys(bounded).sort((a, b) => (bounded[b] ?? 0) - (bounded[a] ?? 0))[0];
    if (dropKey !== undefined) delete bounded[dropKey];
    bounded[key] = next[key] ?? 1;
  }
  return bounded;
}

function decodeStoreEnvelope(raw: string): JupiterV2StoreEnvelope | null {
  try {
    const decoded = Schema.decodeUnknownSync(StoreEnvelopeJsonSchema)(raw);
    return decoded.version === JUPITER_V2_SHADOW_EVIDENCE_VERSION ? decoded : null;
  } catch {
    return null;
  }
}

function invalidParseResult(): JupiterV2ShadowEvidenceParseResult {
  return {
    store: emptyJupiterV2ShadowEvidenceStore(),
    status: "invalid",
    droppedEntries: 0,
  };
}

export function parseJupiterV2ShadowEvidence(
  raw: string | null,
): JupiterV2ShadowEvidenceParseResult {
  if (raw === null || raw.trim().length === 0) {
    return {
      store: emptyJupiterV2ShadowEvidenceStore(),
      status: "missing",
      droppedEntries: 0,
    };
  }
  const envelope = decodeStoreEnvelope(raw);
  if (envelope === null) return invalidParseResult();
  const parsedEntries: JupiterV2ShadowEvidenceEntry[] = [];
  let droppedEntries = 0;
  for (const candidate of envelope.entries) {
    const decoded = Schema.decodeUnknownOption(EvidenceEntrySchema)(candidate);
    if (Option.isNone(decoded)) {
      droppedEntries += 1;
      continue;
    }
    parsedEntries.push(normalizeDecodedEntry(decoded.value));
  }
  const excess = Math.max(0, parsedEntries.length - JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES);
  const entries =
    excess > 0
      ? parsedEntries.slice(parsedEntries.length - JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES)
      : parsedEntries;
  const updatedAtMs =
    envelope.updatedAtMs !== undefined && envelope.updatedAtMs !== null && envelope.updatedAtMs > 0
      ? envelope.updatedAtMs
      : null;
  return {
    store: {
      version: JUPITER_V2_SHADOW_EVIDENCE_VERSION,
      updatedAtMs,
      counters: parseCounters(envelope.counters),
      fallbackReasons: boundedCountsRecord(envelope.fallbackReasons),
      routerCounts: boundedCountsRecord(envelope.routerCounts, isRouterKey),
      entries,
    },
    status: "valid",
    droppedEntries: droppedEntries + excess,
  };
}

function nonNegativeOutcomeNumber(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export function buildJupiterV2ShadowEvidenceEntry(
  outcome: JupiterV2ShadowComparisonOutcome,
): JupiterV2ShadowEvidenceEntry | null {
  const raw = {
    at: outcome.atMs,
    router: outcome.router,
    decision: outcome.decision,
    v2NetOutAtomic: (outcome.v2NetOutAtomic >= 0n ? outcome.v2NetOutAtomic : 0n).toString(),
    v1NetOutAtomic: (outcome.v1NetOutAtomic >= 0n ? outcome.v1NetOutAtomic : 0n).toString(),
    deltaBps:
      outcome.deltaBps !== null && Number.isFinite(outcome.deltaBps) ? outcome.deltaBps : null,
    priorityFeeLamports: nonNegativeOutcomeNumber(outcome.priorityFeeLamports),
    invariantOk: outcome.invariantOk,
    verified: outcome.verified,
    violationCodes: sanitizeViolationCodes(outcome.violationCodes),
    fallbackReason: normalizeOptionalLabel(outcome.fallbackReason),
    latencyMs: nonNegativeOutcomeNumber(outcome.latencyMs),
  };
  const decoded = Schema.decodeUnknownOption(EvidenceEntrySchema)(raw);
  return Option.isSome(decoded) ? normalizeDecodedEntry(decoded.value) : null;
}

function nextCounters(
  counters: JupiterV2ShadowEvidenceCounters,
  entry: JupiterV2ShadowEvidenceEntry,
): JupiterV2ShadowEvidenceCounters {
  return {
    totalRecorded: counters.totalRecorded + 1,
    v2: counters.v2 + (entry.decision === "v2" ? 1 : 0),
    v1: counters.v1 + (entry.decision === "v1" ? 1 : 0),
    fallbackV1: counters.fallbackV1 + (entry.decision === "fallback-v1" ? 1 : 0),
    verified: counters.verified + (entry.verified ? 1 : 0),
    invariantFailures: counters.invariantFailures + (entry.verified && !entry.invariantOk ? 1 : 0),
  };
}

function appendBoundedEntry(
  entries: ReadonlyArray<JupiterV2ShadowEvidenceEntry>,
  entry: JupiterV2ShadowEvidenceEntry,
): ReadonlyArray<JupiterV2ShadowEvidenceEntry> {
  const next = [...entries, entry];
  return next.length > JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES
    ? next.slice(next.length - JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES)
    : next;
}

/** Append one entry, keeping only the newest bounded ring and updating counters. */
export function appendJupiterV2ShadowEvidence(
  store: JupiterV2ShadowEvidenceStore,
  entry: JupiterV2ShadowEvidenceEntry,
  options: { readonly nowMs?: number | undefined } = {},
): JupiterV2ShadowEvidenceStore {
  const decoded = Schema.decodeUnknownOption(EvidenceEntrySchema)(entry);
  if (Option.isNone(decoded)) return store;
  const normalized = normalizeDecodedEntry(decoded.value);
  const stampedAt =
    options.nowMs !== undefined && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? options.nowMs
      : normalized.at;
  return {
    version: JUPITER_V2_SHADOW_EVIDENCE_VERSION,
    updatedAtMs: stampedAt,
    counters: nextCounters(store.counters, normalized),
    fallbackReasons:
      normalized.fallbackReason === null
        ? store.fallbackReasons
        : incrementBoundedCount(store.fallbackReasons, normalized.fallbackReason),
    routerCounts:
      normalized.router === null
        ? store.routerCounts
        : incrementBoundedCount(store.routerCounts, normalized.router),
    entries: appendBoundedEntry(store.entries, normalized),
  };
}

export function serializeJupiterV2ShadowEvidence(store: JupiterV2ShadowEvidenceStore): string {
  return JSON.stringify(store);
}

/**
 * Read-modify-write one shadow outcome into SQLite metadata. Never fails: a
 * metadata read/write error is swallowed so shadow evidence can never disturb
 * the v1 swap path. The read-modify-write is sequential in-process because the
 * adapter shadow probe is single-flight; a malformed stored row is replaced by
 * a fresh store containing the new entry.
 */
export function recordJupiterV2ShadowEvidence(
  db: Pick<DbApi, "getMetadata" | "setMetadata">,
  entry: JupiterV2ShadowEvidenceEntry,
  options: { readonly nowMs?: number | undefined } = {},
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const raw = yield* db
      .getMetadata(JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const parsed = parseJupiterV2ShadowEvidence(raw);
    const next = appendJupiterV2ShadowEvidence(parsed.store, entry, options);
    yield* db
      .setMetadata(
        JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD,
        serializeJupiterV2ShadowEvidence(next),
      )
      .pipe(Effect.catch(() => Effect.void));
  });
}

/** Async recorder wired into the adapter's detached shadow probe (fail-open). */
export function createJupiterV2ShadowEvidenceRecorder(
  db: Pick<DbApi, "getMetadata" | "setMetadata">,
): JupiterV2ShadowEvidenceRecorder {
  return async (entry) => {
    try {
      await Effect.runPromise(recordJupiterV2ShadowEvidence(db, entry));
    } catch {
      // Fail-open: evidence persistence must never surface to the quote path.
    }
  };
}
