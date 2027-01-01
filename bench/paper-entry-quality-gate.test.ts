/**
 * Default-off, paper-only ENTRY quality gates. The live path must never be
 * gated, unmeasured fee ratios must fail open, and both switches stay off
 * unless explicitly enabled via env.
 */
import { describe, expect, it } from "vitest";
import { evaluatePaperEntryQualityGate } from "../engine/cycle/paper-entry-quality-gate.js";
import type { PoolMetrics } from "../engine/types.js";

const measured = (
  feeIlRatio: number,
): Pick<PoolMetrics, "feeIlRatio" | "provenance" | "feesMeasured"> => ({
  feeIlRatio,
  provenance: "datapi",
  feesMeasured: true,
});

const modeled = (
  feeIlRatio: number,
): Pick<PoolMetrics, "feeIlRatio" | "provenance" | "feesMeasured"> => ({
  feeIlRatio,
  provenance: "heuristic",
  feesMeasured: false,
});

describe("paper entry quality gate", () => {
  it("defaults to off", () => {
    expect(
      evaluatePaperEntryQualityGate({
        paperTrading: true,
        confidence: 0.1,
        metrics: measured(0.5),
        env: {},
      }),
    ).toEqual({ blocked: false });
  });

  it("never blocks the live path even when enabled", () => {
    const env = {
      PAPER_ENTRY_FEE_IL_FLOOR_ENABLED: "true",
      PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED: "true",
    };
    expect(
      evaluatePaperEntryQualityGate({
        paperTrading: false,
        confidence: 0.1,
        metrics: measured(0.5),
        env,
      }),
    ).toEqual({ blocked: false });
  });

  it("fee/IL floor blocks only measured ratios below the default 4.5 floor", () => {
    const env = { PAPER_ENTRY_FEE_IL_FLOOR_ENABLED: "1" };
    const blocked = evaluatePaperEntryQualityGate({
      paperTrading: true,
      confidence: 0.9,
      metrics: measured(4.49),
      env,
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.blocked && blocked.gate).toBe("fee-il-floor");

    expect(
      evaluatePaperEntryQualityGate({
        paperTrading: true,
        confidence: 0.9,
        metrics: measured(4.5),
        env,
      }).blocked,
    ).toBe(false);
  });

  it("fee/IL floor fails open on unmeasured fees", () => {
    expect(
      evaluatePaperEntryQualityGate({
        paperTrading: true,
        confidence: 0.9,
        metrics: modeled(0.5),
        env: { PAPER_ENTRY_FEE_IL_FLOOR_ENABLED: "true" },
      }).blocked,
    ).toBe(false);
  });

  it("confidence floor blocks below the default 0.70 floor and honors a custom threshold", () => {
    const env = { PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED: "on" };
    const verdict = evaluatePaperEntryQualityGate({
      paperTrading: true,
      confidence: 0.69,
      metrics: measured(20),
      env,
    });
    expect(verdict.blocked).toBe(true);
    expect(verdict.blocked && verdict.gate).toBe("confidence-floor");

    expect(
      evaluatePaperEntryQualityGate({
        paperTrading: true,
        confidence: 0.7,
        metrics: measured(20),
        env,
      }).blocked,
    ).toBe(false);

    expect(
      evaluatePaperEntryQualityGate({
        paperTrading: true,
        confidence: 0.75,
        metrics: measured(20),
        env: {
          PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED: "true",
          PAPER_ENTRY_CONFIDENCE_FLOOR_MIN: "0.8",
        },
      }).blocked,
    ).toBe(true);
  });

  it("ignores invalid numeric env values and falls back to the documented defaults", () => {
    const env = {
      PAPER_ENTRY_FEE_IL_FLOOR_ENABLED: "TRUE",
      PAPER_ENTRY_FEE_IL_FLOOR_MIN: "not-a-number",
      PAPER_ENTRY_CONFIDENCE_FLOOR_ENABLED: "yes",
      PAPER_ENTRY_CONFIDENCE_FLOOR_MIN: "-1",
    };
    expect(
      evaluatePaperEntryQualityGate({
        paperTrading: true,
        confidence: 0.69,
        metrics: measured(4.4),
        env,
      }).blocked,
    ).toBe(true);
    expect(
      evaluatePaperEntryQualityGate({
        paperTrading: true,
        confidence: 0.8,
        metrics: measured(4.5),
        env,
      }).blocked,
    ).toBe(false);
  });
});
