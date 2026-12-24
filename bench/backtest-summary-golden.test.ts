// Golden-frame gate for the `prism backtest` summary report (ops/backtest/summary.ts).
//
// The summary is a pure function of the `BacktestSummary` document, so the fixture IS that
// document. Each fixture must format to its committed golden byte for byte; wording,
// ordering, alignment or a dropped row is a diff that has to be deliberate. The Blood leg
// (native/blood/backtest_summary_frame.blood) is diffed against the same goldens by the
// parity gate.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatBacktestSummary } from "../ops/backtest/summary.js";
import { GOLDEN_DIR, loadSummary, summaryText } from "../scripts/blood/backtest-summary-frame.js";

const FIXTURES = ["full", "minimal"] as const;

describe("backtest summary goldens", () => {
  for (const name of FIXTURES) {
    it(`matches the committed ${name} summary`, () => {
      const golden = readFileSync(join(GOLDEN_DIR, `frame-${name}.txt`), "utf8");
      expect(summaryText(join(GOLDEN_DIR, `${name}.json`))).toBe(golden);
    });
  }

  it("is sensitive to the payload, not a static blob", () => {
    const summary = loadSummary(join(GOLDEN_DIR, "full.json"));
    const changed = formatBacktestSummary({ ...summary, tickCount: summary.tickCount + 1 });
    expect(changed).not.toBe(formatBacktestSummary(summary));
    expect(changed).toContain(`ticks ${summary.tickCount + 1}`);
  });

  it("rounds half-up at the printed digit", () => {
    const summary = loadSummary(join(GOLDEN_DIR, "full.json"));
    const text = formatBacktestSummary({
      ...summary,
      rows: summary.rows.map((row) => ({ ...row, winRatePct: 33.35, sharpe: 1.005 })),
    });
    expect(text).toContain("33.4%");
    expect(text).toContain("1.01");
  });

  it("keeps money locale-independent", () => {
    const text = formatBacktestSummary(loadSummary(join(GOLDEN_DIR, "full.json")));
    expect(text).toContain("+$123.45");
    expect(text).not.toContain("123,45");
  });
});
