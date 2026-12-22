/**
 * ascii-charts: deterministic terminal renderers.
 *
 * These are snapshot-free, explicit-string tests: a renderer that silently
 * changes its marker or spacing breaks the CLI/TUI contract. Failure modes:
 * an off-by-one bucket, a missing active marker, a span outside the grid, and
 * a heatmap that mislabels the ISO week start.
 */
import { describe, expect, it } from "vitest";
import {
  renderDailyCalendarHeatmap,
  renderPnlSparkline,
  renderPositionRangeBar,
} from "../engine/ascii-charts.js";

describe("renderPositionRangeBar", () => {
  it("marks range brackets, entry E and current C", () => {
    expect(renderPositionRangeBar(100, 110, 90, 120, 9)).toBe("[──E─C──]");
  });

  it("includes an out-of-range current price in the scale", () => {
    const rendered = renderPositionRangeBar(100, 140, 90, 120, 9);
    expect(rendered.startsWith("[")).toBe(true);
    expect(rendered.endsWith("C")).toBe(true);
    expect(rendered).toContain("E");
  });

  it("fails closed on invalid prices or an inverted range", () => {
    expect(renderPositionRangeBar(100, 0, 90, 120)).toBe("");
    expect(renderPositionRangeBar(100, 110, 120, 90)).toBe("");
    expect(renderPositionRangeBar(Number.NaN, 110, 90, 120)).toBe("");
  });
});

describe("renderPnlSparkline", () => {
  it("maps a full ascending series to every block", () => {
    expect(renderPnlSparkline([0, 1, 2, 3, 4, 5, 6, 7])).toBe("▁▂▃▄▅▆▇█");
  });

  it("renders a flat series as middle blocks", () => {
    expect(renderPnlSparkline([5, 5, 5])).toBe("▄▄▄");
  });

  it("skips non-finite samples and returns empty for no data", () => {
    expect(renderPnlSparkline([0, Number.NaN, 7])).toBe("▁█");
    expect(renderPnlSparkline([])).toBe("");
  });
});

describe("renderDailyCalendarHeatmap", () => {
  it("groups days into Monday-first ISO weeks with intensity blocks", () => {
    const rendered = renderDailyCalendarHeatmap([
      { date: "2026-01-05", pnlUsd: 10 },
      { date: "2026-01-06", pnlUsd: -5 },
      { date: "2026-01-12", pnlUsd: 0 },
    ]);
    expect(rendered).toBe("2026-01-05  █▒·····\n2026-01-12  ░······");
  });

  it("drops invalid dates/values and returns empty with no rows", () => {
    expect(
      renderDailyCalendarHeatmap([
        { date: "not-a-date", pnlUsd: 10 },
        { date: "2026-01-05", pnlUsd: Number.NaN },
      ]),
    ).toBe("");
    expect(renderDailyCalendarHeatmap([])).toBe("");
  });

  it("rejects impossible calendar dates that Date.parse would normalize", () => {
    expect(renderDailyCalendarHeatmap([{ date: "2026-02-30", pnlUsd: 10 }])).toBe("");
  });
});
