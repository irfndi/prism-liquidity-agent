import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import {
  readJupiterV2EvidenceKernel,
  type JupiterV2EvidenceKernelDeps,
} from "./blood-jupiter-v2-evidence-kernel.js";
import {
  JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES,
  JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD,
  parseJupiterV2ShadowEvidence,
  type JupiterV2ShadowEvidenceCounters,
  type JupiterV2ShadowEvidenceParseStatus,
} from "./jupiter-v2-evidence.js";
import {
  evaluateJupiterV2PromotionGate,
  type JupiterV2PromotionGateReport,
  type JupiterV2PromotionThresholds,
  type JupiterV2ReasonCount,
  type JupiterV2RouterCount,
} from "./jupiter-v2-promotion.js";

/**
 * Read-only Jupiter Swap V2 shadow evidence report (Issue #498 Part 1).
 *
 * Pure builder + read-only SQLite loader for `prism jupiter-v2 report`. The
 * report surfaces the bounded shadow A/B ledger summary plus the pure
 * READY/NOT_READY promotion gate. It never writes, migrates, or enables live
 * V2 execution.
 */

interface JupiterV2ShadowEvidenceSummary {
  readonly metadataKey: string;
  readonly present: boolean;
  readonly status: JupiterV2ShadowEvidenceParseStatus;
  readonly droppedEntries: number;
  readonly storedEntries: number;
  readonly maxEntries: number;
  readonly updatedAtMs: number | null;
  readonly counters: JupiterV2ShadowEvidenceCounters;
  readonly fallbackReasons: ReadonlyArray<JupiterV2ReasonCount>;
  readonly routerCounts: ReadonlyArray<JupiterV2RouterCount>;
}

export interface JupiterV2ShadowReport {
  readonly generatedAtMs: number;
  readonly evidence: JupiterV2ShadowEvidenceSummary;
  readonly promotion: JupiterV2PromotionGateReport;
  readonly liveV2ExecutionEnabled: false;
  readonly note: string;
}

export interface BuildJupiterV2ShadowReportInput {
  readonly rawEvidence: string | null;
  readonly nowMs?: number | undefined;
  readonly thresholds?: Partial<JupiterV2PromotionThresholds> | undefined;
}

const REPORT_NOTE =
  "Read-only shadow evidence report; live Swap V2 execution is not enabled and " +
  "JUPITER_SWAP_V2_MODE stays off/shadow unless an operator explicitly changes it. " +
  "READY is an evidence-gate preflight verdict, not an execution switch.";

function sortedCountEntries(
  record: Readonly<Record<string, number>>,
): ReadonlyArray<{ readonly key: string; readonly count: number }> {
  return Object.entries(record)
    .filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, count]) => ({ key, count: Math.floor(count) }));
}

function isMissingDbOrTableError(error: Error): boolean {
  const message = error.message.toLowerCase();
  return (
    message.includes("no such table: metadata") ||
    message.includes("unable to open database file") ||
    message.includes("cannot open database")
  );
}

/**
 * Read the raw evidence JSON from the SQLite metadata table without creating
 * or migrating the database. Missing DB/table returns null; real SQLite read
 * errors propagate so the CLI can fail honestly instead of reporting empty.
 * The Blood `jupiter-v2-evidence` kernel is primary; any kernel outage,
 * bsqlite error or malformed document falls back to the TypeScript read below
 * (logged at debug by the kernel client), which is also the parity oracle.
 */
export function readJupiterV2ShadowEvidenceRaw(
  dbPath: string,
  deps: JupiterV2EvidenceKernelDeps = {},
): string | null {
  const kernel = readJupiterV2EvidenceKernel(
    dbPath,
    JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD,
    deps,
  );
  if (kernel !== null) return kernel.value;
  return readJupiterV2ShadowEvidenceRawFallback(dbPath);
}

function readJupiterV2ShadowEvidenceRawFallback(dbPath: string): string | null {
  if (!existsSync(dbPath)) return null;
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (error) {
    if (error instanceof Error && isMissingDbOrTableError(error)) return null;
    throw error;
  }
  try {
    // SAFETY: the SELECT projects exactly the `value` TEXT column.
    const row = db
      .query("SELECT value FROM metadata WHERE key = ?")
      .get(JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD) as { readonly value: string } | null;
    return row?.value ?? null;
  } catch (error) {
    if (error instanceof Error && isMissingDbOrTableError(error)) return null;
    throw error;
  } finally {
    db.close();
  }
}

export function buildJupiterV2ShadowReport(
  input: BuildJupiterV2ShadowReportInput,
): JupiterV2ShadowReport {
  const parsed = parseJupiterV2ShadowEvidence(input.rawEvidence);
  const nowMs = input.nowMs ?? Date.now();
  const promotion = evaluateJupiterV2PromotionGate(parsed.store, {
    nowMs,
    thresholds: input.thresholds,
  });
  return {
    generatedAtMs: nowMs,
    evidence: {
      metadataKey: JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD,
      present: input.rawEvidence !== null,
      status: parsed.status,
      droppedEntries: parsed.droppedEntries,
      storedEntries: parsed.store.entries.length,
      maxEntries: JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES,
      updatedAtMs: parsed.store.updatedAtMs,
      counters: parsed.store.counters,
      fallbackReasons: sortedCountEntries(parsed.store.fallbackReasons).map(({ key, count }) => ({
        reason: key,
        count,
      })),
      routerCounts: sortedCountEntries(parsed.store.routerCounts).map(({ key, count }) => ({
        router: key,
        count,
      })),
    },
    promotion,
    liveV2ExecutionEnabled: false,
    note: REPORT_NOTE,
  };
}

function formatNullableNumber(value: number | null, digits: number): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return value.toFixed(digits);
}

function formatNullablePercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "n/a";
  return `${(rate * 100).toFixed(2)}%`;
}

function formatNullableBps(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `${value.toFixed(2)}bps`;
}

function formatCounts(
  entries: ReadonlyArray<{ readonly label: string; readonly count: number }>,
): string {
  if (entries.length === 0) return "none";
  return entries.map((entry) => `${entry.label}=${entry.count}`).join(", ");
}

export function formatJupiterV2ShadowReportText(report: JupiterV2ShadowReport): string {
  const { evidence, promotion } = report;
  const stats = promotion.stats;
  const thresholds = promotion.thresholds;
  const criteria = promotion.criteria;
  const criterionLine = (label: string, pass: boolean, reason: string): string =>
    `    ${label}: ${pass ? "PASS" : "FAIL"} — ${reason}`;
  const lines = [
    "Jupiter Swap V2 shadow A/B report",
    `  evidence: present=${evidence.present} status=${evidence.status} entries=${evidence.storedEntries}/${evidence.maxEntries} ` +
      `dropped=${evidence.droppedEntries} updatedAtMs=${evidence.updatedAtMs ?? "n/a"}`,
    `  lifetime counters: recorded=${evidence.counters.totalRecorded} v2=${evidence.counters.v2} ` +
      `v1=${evidence.counters.v1} fallbackV1=${evidence.counters.fallbackV1} ` +
      `verified=${evidence.counters.verified} invariantFailures=${evidence.counters.invariantFailures}`,
    `  promotion verdict: ${promotion.verdict}`,
    `  thresholds: minSamples=${thresholds.minSamples} minWindowDays=${thresholds.minWindowDays} ` +
      `minInvariantPassRate=${formatNullablePercent(thresholds.minInvariantPassRate)} ` +
      `maxFallbackRate=${formatNullablePercent(thresholds.maxFallbackRate)} ` +
      `minMeanDeltaBps=${thresholds.minMeanDeltaBps} minWinRate=${formatNullablePercent(thresholds.minWinRate)}`,
    `  stats: samples=${stats.sampleCount} quotes=${stats.quoteCount} ` +
      `invariantPassRate=${formatNullablePercent(stats.invariantPassRate)} ` +
      `fallbackRate=${formatNullablePercent(stats.fallbackRate)} ` +
      `windowDays=${formatNullableNumber(stats.windowDays, 2)} ` +
      `lifetimeRecorded=${stats.lifetimeRecorded}`,
    `  deltas: n=${stats.deltaSampleCount} mean=${formatNullableBps(stats.meanDeltaBps)} ` +
      `median=${formatNullableBps(stats.medianDeltaBps)} winRate=${formatNullablePercent(stats.winRate)} ` +
      `min=${formatNullableBps(stats.minDeltaBps)} max=${formatNullableBps(stats.maxDeltaBps)}`,
    `  decisions: v2=${stats.v2DecisionCount} v1=${stats.v1DecisionCount} fallbackV1=${stats.fallbackCount}`,
    `  fallback reasons: ${formatCounts(
      stats.fallbackReasons.map((entry) => ({ label: entry.reason, count: entry.count })),
    )}`,
    `  routers: ${formatCounts(
      stats.routerCounts.map((entry) => ({ label: entry.router, count: entry.count })),
    )}`,
    `  priority fees: totalLamports=${stats.totalPriorityFeeLamports} meanLatencyMs=${formatNullableNumber(stats.meanLatencyMs, 2)}`,
    "  criteria:",
    criterionLine("sampleSize", criteria.sampleSize.pass, criteria.sampleSize.reason),
    criterionLine("windowSpan", criteria.windowSpan.pass, criteria.windowSpan.reason),
    criterionLine(
      "invariantPassRate",
      criteria.invariantPassRate.pass,
      criteria.invariantPassRate.reason,
    ),
    criterionLine("fallbackRate", criteria.fallbackRate.pass, criteria.fallbackRate.reason),
    criterionLine("netImprovement", criteria.netImprovement.pass, criteria.netImprovement.reason),
    promotion.reasons.length === 0
      ? "  reasons: none"
      : `  reasons: ${promotion.reasons.join(" | ")}`,
    "  live V2 execution: blocked (shadow evidence gate only)",
  ];
  return lines.join("\n");
}
