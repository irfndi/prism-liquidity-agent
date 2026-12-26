/** Fee-disposition reporting (#594): pure event classification + report block. */
import { describe, expect, it } from "vitest";
import { randomUUID } from "crypto";
import * as Effect from "effect/Effect";
import { summarizeFeeDisposition, type FeeDispositionEvent } from "../engine/fee-disposition.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { validateCliEnvelope } from "../engine/harness-contracts.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { makePosition } from "./helpers.js";
import type { JsonValue } from "../engine/types.js";

const POOL = "FeeDispositionPool111111111111111111111111111111";

function event(
  eventName: string,
  fields: {
    valueUsd?: number | null;
    feesUsd?: number | null;
    metadata?: JsonValue | null;
  } = {},
): FeeDispositionEvent {
  return {
    event: eventName,
    valueUsd: fields.valueUsd ?? null,
    feesUsd: fields.feesUsd ?? null,
    metadata: fields.metadata === undefined ? null : JSON.stringify(fields.metadata),
  };
}

describe("summarizeFeeDisposition (pure)", () => {
  it("classifies converted SOL claims, shortfall and exit sweeps", () => {
    const summary = summarizeFeeDisposition([
      event("CLAIM", { feesUsd: 100, metadata: { kind: "periodic_claim" } }),
      event("CLAIM", {
        valueUsd: 95,
        metadata: {
          kind: "fee_accumulation",
          destination: "accumulate-sol",
          bookedNetFeesUsd: 100,
          conversionShortfallUsd: 5,
        },
      }),
      event("CLAIM", { feesUsd: 20, metadata: { kind: "exit_sweep" } }),
    ]);
    expect(summary.claimedFeesUsd).toBeCloseTo(100);
    expect(summary.exitSweptFeesUsd).toBeCloseTo(20);
    expect(summary.convertedToSolUsd).toBeCloseTo(95);
    expect(summary.convertedFeesBookedUsd).toBeCloseTo(100);
    expect(summary.conversionShortfallUsd).toBeCloseTo(5);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(0);
    expect(summary.feeRetentionPct).toBeCloseTo(((120 - 5) / 120) * 100);
    expect(summary.feeEfficiencyPct).toBeCloseTo(((95 + 20) / 120) * 100);
  });

  it("separates compounded fees from idle wallet tokens", () => {
    const summary = summarizeFeeDisposition([
      event("CLAIM", { feesUsd: 100 }),
      event("COMPOUND", { valueUsd: 40, metadata: { kind: "compound" } }),
    ]);
    expect(summary.claimedFeesUsd).toBeCloseTo(100);
    expect(summary.compoundedFeesUsd).toBeCloseTo(40);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(60);
    expect(summary.feeEfficiencyPct).toBeCloseTo(40);
    expect(summary.feeRetentionPct).toBeCloseTo(100);
  });

  it("keeps failed and unresolved conversion legs in idle tokens and counts them", () => {
    const summary = summarizeFeeDisposition([
      event("CLAIM", { feesUsd: 100 }),
      event("CLAIM", {
        metadata: {
          kind: "fee_conversion_failure",
          disposition: "idle_fee_tokens",
          bookedNetFeesUsd: 100,
          error: "route unavailable",
        },
      }),
      event("CLAIM", {
        metadata: {
          kind: "fee_conversion_unresolved",
          disposition: "idle_fee_tokens",
          bookedNetFeesUsd: 0,
        },
      }),
    ]);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(100);
    expect(summary.conversionFailureEvents).toBe(1);
    expect(summary.conversionUnresolvedEvents).toBe(1);
    expect(summary.feeEfficiencyPct).toBeCloseTo(0);
  });

  it("handles partial leg failure: converted proceeds count, failed leg stays idle", () => {
    const summary = summarizeFeeDisposition([
      event("CLAIM", { feesUsd: 100 }),
      event("CLAIM", {
        valueUsd: 57,
        metadata: {
          kind: "fee_accumulation",
          destination: "accumulate-quote",
          bookedNetFeesUsd: 60,
          conversionShortfallUsd: 3,
        },
      }),
      event("CLAIM", {
        metadata: {
          kind: "fee_conversion_failure",
          bookedNetFeesUsd: 40,
        },
      }),
    ]);
    expect(summary.convertedToQuoteUsd).toBeCloseTo(57);
    expect(summary.conversionShortfallUsd).toBeCloseTo(3);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(40);
    expect(summary.feeEfficiencyPct).toBeCloseTo(57);
  });

  it("counts paper accrual and paper compound as claimed/compounded", () => {
    const summary = summarizeFeeDisposition([
      event("CLAIM", { feesUsd: 10, metadata: { kind: "paper_accrual" } }),
      event("COMPOUND", { valueUsd: 4, metadata: { kind: "paper_compound" } }),
      event("CLAIM", { valueUsd: 2, metadata: { kind: "paper_farm_accrual" } }),
    ]);
    expect(summary.claimedFeesUsd).toBeCloseTo(10);
    expect(summary.compoundedFeesUsd).toBeCloseTo(4);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(6);
  });

  it("ignores malformed metadata and empty input", () => {
    expect(summarizeFeeDisposition([]).feeRetentionPct).toBeNull();
    const summary = summarizeFeeDisposition([
      { event: "CLAIM", valueUsd: null, feesUsd: 5, metadata: "{not json" },
    ]);
    expect(summary.claimedFeesUsd).toBeCloseTo(5);
    expect(summary.idleFeeTokensUsd).toBeCloseTo(5);
  });
});

describe("report feeDisposition block", () => {
  it("summarizes closed-position events and validates the additive report envelope", async () => {
    const now = 1_800_000_000_000;
    const layer = DbLive(":memory:");
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        const positionId = "paper-fee-disposition";
        yield* db.savePosition(
          makePosition({
            poolAddress: POOL,
            positionId,
            positionPubKey: null,
            depositedUsd: 100,
            currentValueUsd: 100,
            entryPriceUsd: 150,
            entrySolPriceUsd: 100,
            timestamp: now - 2 * 3_600_000,
            closedAt: now - 3_600_000,
            realizedPnlUsd: 5,
            cumulativeFeesClaimedUsd: 95,
          }),
        );
        const save = (input: {
          event: "CLAIM" | "COMPOUND";
          valueUsd: number | null;
          feesUsd: number | null;
          metadata: JsonValue;
        }) =>
          db.savePositionEvent({
            id: randomUUID(),
            poolAddress: POOL,
            positionPubKey: null,
            positionId,
            event: input.event,
            valueUsd: input.valueUsd,
            feesUsd: input.feesUsd,
            price: null,
            metadata: input.metadata,
            createdAt: now - 4_000_000,
          });
        yield* save({
          event: "CLAIM",
          valueUsd: null,
          feesUsd: 100,
          metadata: { kind: "periodic_claim", disposition: "pending_destination" },
        });
        yield* save({
          event: "CLAIM",
          valueUsd: 95,
          feesUsd: null,
          metadata: {
            kind: "fee_accumulation",
            destination: "accumulate-sol",
            bookedNetFeesUsd: 100,
            conversionShortfallUsd: 5,
            disposition: "converted_sol",
          },
        });
        return yield* buildReportAnalytics({ db, nowMs: now });
      }).pipe(Effect.provide(layer)),
    );
    expect(report.feeDisposition.claimedFeesUsd).toBeCloseTo(100);
    expect(report.feeDisposition.convertedToSolUsd).toBeCloseTo(95);
    expect(report.feeDisposition.conversionShortfallUsd).toBeCloseTo(5);
    expect(report.feeDisposition.idleFeeTokensUsd).toBeCloseTo(0);
    expect(report.feeDisposition.feeEfficiencyPct).toBeCloseTo(95);
    // SAFETY: JSON round-trip of ReportAnalytics yields a plain JSON graph for envelope validation.
    const json = JSON.parse(JSON.stringify(report)) as JsonValue;
    expect(validateCliEnvelope("report", json)).toEqual({ ok: true, issues: [] });
  });
});
