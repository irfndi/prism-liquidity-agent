/**
 * The doctor must READ the engine's effective min ticket, not re-derive it.
 *
 * `engine/config-conflicts.ts` used to compute
 * `max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT)`
 * itself, so the operator-facing advice could name a knob the execution tail
 * (`engine/entry-sizing.ts`) does not actually read once the two formulas drift.
 * It now calls `effectiveEntryMinTicketUsd` and keeps the individual terms for
 * attribution only.
 *
 * The agreement is pinned through the doctor's PUBLIC surface: the
 * `min-ticket-unreachable` conflict quotes the minimum it diagnosed, and that
 * number must be the engine's. A source pin then fails if a local
 * re-derivation reappears — that is the assertion that fails on the
 * pre-refactor source (the message numbers agree today by construction).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { diagnoseEntryCapConflicts, formatEntryCapConflict } from "../engine/config-conflicts.js";
import { effectiveEntryMinTicketUsd } from "../engine/entry-sizing.js";

const FLOORS = [undefined, 0, 10, 12.5, -1, Number.NaN] as const;
const MIN_USD = [undefined, 0, 25, -1, Number.NaN] as const;
const MIN_PCT = [undefined, 0, 0.05, 0.0025, -0.02, Number.NaN] as const;
const EQUITY = [undefined, null, -5, 0, 110, 40_000, Number.NaN] as const;

/** The minimum the doctor quoted in its unreachable-minimum message. */
function diagnosedMinimumUsd(maxEntrySizeUsd: number, input: TicketInput): number | null {
  const conflicts = diagnoseEntryCapConflicts({
    ...input,
    maxEntrySizeUsd,
    maxPerPoolAllocationPct: 0.4,
  });
  const unreachable = conflicts.find((conflict) => conflict.code === "min-ticket-unreachable");
  if (unreachable === undefined) return null;
  // "<maximum> < <minimum> — …"; the minimum label may be
  // `MIN_ENTRY_SIZE_USD $X`, `ENTRY_SIZE_FLOOR_USD $X` or
  // `MIN_ENTRY_SIZE_PCT P% ($X)` — the dollar amount is the last one there.
  const minimumLabel = unreachable.message.split(" < ")[1]?.split(" — ")[0] ?? "";
  const amounts = [...minimumLabel.matchAll(/\$([0-9.]+)/g)].map((match) => Number(match[1]));
  return amounts.length === 0 ? null : amounts[amounts.length - 1]!;
}

interface TicketInput {
  readonly entrySizeFloorUsd: number | undefined;
  readonly minEntrySizeUsd?: number | undefined;
  readonly minEntrySizePct?: number | undefined;
  readonly equityUsd?: number | null | undefined;
}

describe("config-conflicts — the doctor reads the engine's min ticket", () => {
  it("quotes effectiveEntryMinTicketUsd across the floor × min × pct × equity grid", () => {
    let checked = 0;
    for (const entrySizeFloorUsd of FLOORS) {
      for (const minEntrySizeUsd of MIN_USD) {
        for (const minEntrySizePct of MIN_PCT) {
          for (const equityUsd of EQUITY) {
            const input: TicketInput = {
              entrySizeFloorUsd,
              minEntrySizeUsd,
              minEntrySizePct,
              equityUsd,
            };
            const engineValue = effectiveEntryMinTicketUsd(input);
            if (!(engineValue > 0)) continue;
            // An entry ceiling HALF the requirement makes the minimum
            // unreachable, so the doctor reports it.
            const diagnosed = diagnosedMinimumUsd(engineValue / 2, input);
            expect(
              diagnosed,
              `floor=${String(entrySizeFloorUsd)} min=${String(minEntrySizeUsd)} pct=${String(minEntrySizePct)} equity=${String(equityUsd)} engine=${engineValue}`,
            ).toBe(Number(engineValue.toFixed(2)));
            checked += 1;
          }
        }
      }
    }
    // The grid is not vacuous: most combinations have a positive requirement.
    expect(checked).toBeGreaterThan(100);
  });

  it("reports the binding knob, not a recomputed value", () => {
    // equity 110 × 5% = $5.50 < ENTRY_SIZE_FLOOR_USD $10 → the floor binds.
    const floorInput: TicketInput = {
      entrySizeFloorUsd: 10,
      minEntrySizeUsd: 0,
      minEntrySizePct: 0.05,
      equityUsd: 110,
    };
    expect(effectiveEntryMinTicketUsd(floorInput)).toBe(10);
    const floorConflict = diagnoseEntryCapConflicts({
      ...floorInput,
      maxEntrySizeUsd: 8,
      maxPerPoolAllocationPct: 0.4,
    }).find((conflict) => conflict.code === "min-ticket-unreachable");
    expect(floorConflict?.message).toContain("ENTRY_SIZE_FLOOR_USD $10.00");

    // equity 40 000 × 5% = $2000 above the floor → the percentage binds.
    const pctInput: TicketInput = {
      entrySizeFloorUsd: 10,
      minEntrySizeUsd: 25,
      minEntrySizePct: 0.05,
      equityUsd: 40_000,
    };
    expect(effectiveEntryMinTicketUsd(pctInput)).toBe(2_000);
    const pctConflict = diagnoseEntryCapConflicts({
      ...pctInput,
      maxEntrySizeUsd: 500,
      maxPerPoolAllocationPct: 0.4,
    }).find((conflict) => conflict.code === "min-ticket-unreachable");
    expect(pctConflict?.message).toContain("MIN_ENTRY_SIZE_PCT 5.0% ($2000.00)");
  });

  it("carries no local re-derivation of the min ticket", () => {
    const source = readFileSync(
      path.resolve(import.meta.dirname, "..", "engine", "config-conflicts.ts"),
      "utf8",
    );
    expect(source).toContain("effectiveEntryMinTicketUsd(");
    // The two copies the refactor deleted: a local static-floor max and a local
    // pct-of-equity helper. Either reappearing re-opens the doctor/engine drift.
    expect(source).not.toContain("resolveStaticTicketFloor");
    expect(source).not.toContain("pctOfEquity");
  });
});

describe("config-conflicts — AX-CAP effective bounds supersede the static terms", () => {
  // The measured small book from #590/HOME-363: $127 equity, the shipped 5 %
  // MAX_ENTRY_SIZE_PCT, and a derived policy whose overhead floor is above it.
  const SMALL_BOOK = {
    entrySizeFloorUsd: 10,
    minEntrySizeUsd: 0,
    minEntrySizePct: 0,
    maxEntrySizeUsd: 10_000,
    maxEntrySizePct: 0.05,
    maxPerPoolAllocationPct: 0.4,
    equityUsd: 127,
  } as const;

  it("names the derived floor the engine enforces, not the static $10 one", () => {
    // A policy whose derived ceiling still sits under its own floor: the case
    // the pre-fix wiring produced on every small book (floor $43.72 against a
    // $6.35 percentage ceiling), where the message named ENTRY_SIZE_FLOOR_USD
    // $10.00 — a floor the execution tail was not applying.
    const conflict = diagnoseEntryCapConflicts({
      ...SMALL_BOOK,
      minTicketOverrideUsd: 43.72,
      maxEntryOverrideUsd: 6.35,
    }).find((entry) => entry.code === "min-ticket-unreachable");
    expect(conflict?.message).toContain("derived capital-policy floor ($43.72)");
    expect(conflict?.message).not.toContain("ENTRY_SIZE_FLOOR_USD $10.00 <");
  });

  it("reports no unreachable ticket once the effective bounds agree", () => {
    // Post-fix: the derived ticket is BOTH the floor and the ceiling, so the
    // book deploys instead of refusing every ENTER at [entry-size].
    const conflicts = diagnoseEntryCapConflicts({
      ...SMALL_BOOK,
      minTicketOverrideUsd: 17.09,
      maxEntryOverrideUsd: 17.09,
    });
    expect(conflicts.find((entry) => entry.code === "min-ticket-unreachable")).toBeUndefined();
  });

  it("leaves the static diagnosis untouched when no effective bounds are supplied", () => {
    const conflicts = diagnoseEntryCapConflicts(SMALL_BOOK);
    expect(conflicts.find((entry) => entry.code === "min-ticket-unreachable")?.message).toContain(
      "ENTRY_SIZE_FLOOR_USD $10.00",
    );
  });
});

describe("config-conflicts — impossible MIN_RANGE_HALF_WIDTH_PCT under the 70-bin cap", () => {
  const BASE = {
    maxEntrySizeUsd: 10_000,
    maxPerPoolAllocationPct: 0.4,
  } as const;

  it("flags the live 25% floor and names the exact implied minimum binStep (66)", () => {
    const conflicts = diagnoseEntryCapConflicts({ ...BASE, minRangeHalfWidthPct: 25 });
    const conflict = conflicts.find((entry) => entry.code === "min-range-half-width-unreachable");
    expect(conflict).toBeDefined();
    expect(conflict!.message).toContain("MIN_RANGE_HALF_WIDTH_PCT 25%");
    expect(conflict!.message).toContain("70-bin single-position cap");
    expect(conflict!.message).toContain("half-width 34 bins");
    expect(conflict!.message).toContain("binStep >= 66");
    expect(conflict!.message).toContain("[range-width]");
    expect(conflict!.message).toContain("needs operator approval");
    const recs = conflict!.recommendations.join(" ");
    expect(recs).toContain("lower MIN_RANGE_HALF_WIDTH_PCT from 25% to at most 7.0%");
    expect(recs).toContain("raise MARKET_SCAN_MIN_BIN_STEP to at least 66");
    expect(recs).toContain("set MIN_RANGE_HALF_WIDTH_PCT=0");
    expect(formatEntryCapConflict(conflict!)).toContain("needs user approval");
  });

  it("stays silent at the default 5% floor and when the floor is disabled", () => {
    for (const minRangeHalfWidthPct of [undefined, 0, 5, 7]) {
      const conflicts = diagnoseEntryCapConflicts({ ...BASE, minRangeHalfWidthPct });
      expect(
        conflicts.find((entry) => entry.code === "min-range-half-width-unreachable"),
      ).toBeUndefined();
    }
  });

  it("flags any floor whose implied binStep exceeds 20 (e.g. 10% -> 29, 8% -> 23)", () => {
    for (const [minRangeHalfWidthPct, minBinStep] of [
      [10, 29],
      [8, 23],
    ] as const) {
      const conflict = diagnoseEntryCapConflicts({
        ...BASE,
        minRangeHalfWidthPct,
      }).find((entry) => entry.code === "min-range-half-width-unreachable");
      expect(conflict, `${minRangeHalfWidthPct}%`).toBeDefined();
      expect(conflict!.message).toContain(`binStep >= ${minBinStep}`);
    }
  });

  it("fires even when ticket bounds are unavailable (range-width is ticket-independent)", () => {
    const conflict = diagnoseEntryCapConflicts({
      maxEntrySizeUsd: 0,
      maxPerPoolAllocationPct: 0.4,
      minRangeHalfWidthPct: 25,
    }).find((entry) => entry.code === "min-range-half-width-unreachable");
    expect(conflict).toBeDefined();
    expect(conflict!.message).toContain("binStep >= 66");
  });

  it("omits the unsupported MARKET_SCAN_MIN_BIN_STEP recommendation when the implied binStep exceeds 100", () => {
    const conflict = diagnoseEntryCapConflicts({
      ...BASE,
      minRangeHalfWidthPct: 50,
    }).find((entry) => entry.code === "min-range-half-width-unreachable");
    expect(conflict).toBeDefined();
    expect(conflict!.message).toContain("binStep >= 120");
    const recs = conflict!.recommendations.join(" ");
    expect(recs).not.toContain("MARKET_SCAN_MIN_BIN_STEP");
    expect(recs).toContain("lower MIN_RANGE_HALF_WIDTH_PCT from 50% to at most 7.0%");
    expect(recs).toContain("set MIN_RANGE_HALF_WIDTH_PCT=0");
    // Supported implied binSteps (25% -> 66) keep the scan-universe option.
    const supported = diagnoseEntryCapConflicts({
      ...BASE,
      minRangeHalfWidthPct: 25,
    }).find((entry) => entry.code === "min-range-half-width-unreachable");
    expect(supported!.recommendations.join(" ")).toContain(
      "raise MARKET_SCAN_MIN_BIN_STEP to at least 66",
    );
  });
});
