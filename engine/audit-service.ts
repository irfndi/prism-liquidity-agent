import { Effect, Layer } from "effect";
import { randomUUID } from "crypto";
import { AuditService, type AuditApi } from "./services.js";
import { DbService } from "./services.js";
import type { PoolMetrics } from "./types.js";
import { withDerivedProvenance } from "./types.js";
import { stringifySafe, parseBigIntSafe } from "./bigint-json.js";
import {
  LEGACY_DECISION_POLICY_VERSION,
  parseRuleIdsJson,
  resolveAuditRuleIds,
} from "./rule-attribution.js";

interface RiskResult {
  approved: boolean;
  reason: string;
  adjustedSizeUsd?: number;
}

/**
 * AX-PERF: persist a COMPACT projection of PoolMetrics for audit.
 * The full metrics embed the entire bin array (~41 bins with bigint
 * reserves ≈ 6 KB/row — 96% of metrics_json, and the audit table was the
 * fastest-growing store at ~900 MB/15 d on live). No consumer reads bins
 * back from audit: prompts/CLI use action/confidence/reasoning only, and
 * evolution trains from `signal_snapshots` scalars. This mirrors the
 * snapshot precedent (`pool_snapshots.bin_array_json` stores `bins: []`
 * with full bins only under ENABLE_SNAPSHOT_CAPTURE): keep every scalar
 * (fee/IL, authenticity, utilization, provenance, pool stats) and the
 * bin-array bounds, drop only the per-bin rows. Readback type is unchanged
 * (PoolMetrics with empty bins); pre-compaction rows still parse as-is.
 */
export function compactMetricsForAudit(metrics: PoolMetrics): PoolMetrics {
  const binArray: PoolMetrics["binArray"] = {
    lowerBinId: metrics.binArray.lowerBinId,
    upperBinId: metrics.binArray.upperBinId,
    activeBinId: metrics.binArray.activeBinId,
    bins: [],
  };
  if (metrics.binArray.binStep !== undefined) binArray.binStep = metrics.binArray.binStep;
  if (metrics.binArray.reservesKnown !== undefined) {
    binArray.reservesKnown = metrics.binArray.reservesKnown;
  }
  if (metrics.binArray.binUtilizationOverride !== undefined) {
    binArray.binUtilizationOverride = metrics.binArray.binUtilizationOverride;
  }
  return { ...metrics, binArray };
}

function unknownRiskResult(): RiskResult {
  return { approved: false, reason: "unknown" };
}

function toRiskResult(raw: { approved?: unknown; reason?: unknown } | null): RiskResult {
  if (raw === null) return unknownRiskResult();
  const approved = readBoolean(raw.approved);
  if (approved === null) return unknownRiskResult();
  const reason = readString(raw.reason);
  if (reason === null && raw.reason !== undefined) return unknownRiskResult();
  return { approved, reason: reason ?? "unknown" };
}

function parseRiskResult(json: string | null): RiskResult {
  if (!json) return unknownRiskResult();
  try {
    const parsed: unknown = JSON.parse(json);
    // DB-sourced riskResultJson is untrusted: validate the shape instead of
    // asserting, so a null/array/odd-typed value cannot masquerade as a
    // valid risk result (which would fail the caller's fallback logic).
    // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
    const raw =
      parsed !== null && parsed instanceof Object && !(parsed instanceof Function)
        ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          (parsed as { approved?: unknown; reason?: unknown })
        : null;
    return toRiskResult(raw);
  } catch {
    // DB-sourced riskResultJson may be malformed (older rows, partial writes);
    // a bad parse must never fail the whole getRecentDecisions call.
    return unknownRiskResult();
  }
}

function readBoolean<T>(value: T): boolean | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object Boolean]" ? (value as boolean) : null;
}

function readString<T>(value: T): string | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

export const AuditLive = Layer.effect(
  AuditService,
  Effect.gen(function* () {
    const db = yield* DbService;

    const api: AuditApi = {
      recordDecision: (record) =>
        Effect.gen(function* () {
          yield* db.saveAudit({
            // Unique per decision: a pool now yields several decisions in one
            // cycle (multiple positions), and two same-pool decisions in the
            // same millisecond must not collide on the primary key.
            id: `${record.cycleId}-${record.poolAddress}-${record.timestamp}-${randomUUID()}`,
            timestamp: record.timestamp,
            cycleId: record.cycleId,
            poolAddress: record.poolAddress,
            action: record.action,
            confidence: record.confidence,
            reasoning: record.reasoning,
            metricsJson: record.metrics
              ? stringifySafe(compactMetricsForAudit(record.metrics))
              : null,
            riskResultJson: stringifySafe(record.riskResult),
            executed: record.executed,
            paperTrading: record.paperTrading,
            txSignature: record.txSignature ?? null,
            error: record.error ?? null,
            ruleIdsJson: stringifySafe(
              resolveAuditRuleIds(record.ruleIds, record.reasoning, record.riskResult.reason),
            ),
            policyVersion: record.policyVersion ?? LEGACY_DECISION_POLICY_VERSION,
            positionId: record.positionId ?? null,
          });
        }),

      getRecentDecisions: (limit = 100) =>
        Effect.gen(function* () {
          const rows = yield* db.getRecentAudit(limit);
          return rows.map((row) => ({
            timestamp: row.timestamp,
            cycleId: row.cycleId,
            poolAddress: row.poolAddress,
            action: row.action,
            confidence: row.confidence,
            reasoning: row.reasoning,
            // Pre-provenance persisted rows carry the old boolean pair;
            // derive the tag so hasMeasured* mean the same on replayed reads.
            metrics: row.metricsJson
              ? withDerivedProvenance(parseBigIntSafe<PoolMetrics>(row.metricsJson))
              : undefined,
            riskResult: parseRiskResult(row.riskResultJson),
            executed: row.executed,
            paperTrading: row.paperTrading,
            txSignature: row.txSignature ?? undefined,
            error: row.error ?? undefined,
            ruleIds: parseRuleIdsJson(row.ruleIdsJson) ?? undefined,
            policyVersion: row.policyVersion ?? undefined,
            positionId: row.positionId ?? undefined,
          }));
        }),
    };

    return api;
  }),
);
