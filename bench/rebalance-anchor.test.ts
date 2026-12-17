import { describe, expect, it } from "vitest";
import { positionRangeChangedOrOpenedAt } from "../engine/program.js";

describe("positionRangeChangedOrOpenedAt", () => {
  it("anchors a fresh ENTER row on its timestamp, not lastRebalanceAt=0", () => {
    const now = 1_800_000_000_000;
    const pos = { timestamp: now - 40 * 60_000, lastRebalanceAt: 0 };
    expect(positionRangeChangedOrOpenedAt(pos)).toBe(now - 40 * 60_000);
    expect(now - positionRangeChangedOrOpenedAt(pos)).toBe(40 * 60_000);
  });

  it("uses lastRebalanceAt after a range-establishing rebalance", () => {
    const now = 1_800_000_000_000;
    const pos = { timestamp: now - 5 * 3_600_000, lastRebalanceAt: now - 2 * 3_600_000 };
    expect(positionRangeChangedOrOpenedAt(pos)).toBe(now - 2 * 3_600_000);
  });

  it("falls back to timestamp when lastRebalanceAt predates it", () => {
    const pos = { timestamp: 2_000, lastRebalanceAt: 1_000 };
    expect(positionRangeChangedOrOpenedAt(pos)).toBe(2_000);
  });

  it("returns 0 for unusable anchors", () => {
    expect(positionRangeChangedOrOpenedAt({ timestamp: 0, lastRebalanceAt: 0 })).toBe(0);
    expect(positionRangeChangedOrOpenedAt({ timestamp: Number.NaN, lastRebalanceAt: -5 })).toBe(0);
  });
});
