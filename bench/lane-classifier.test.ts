import { describe, it, expect } from "vitest";
import { laneIdOfMode, prospectiveLaneId } from "../engine/strategy-service.js";

describe("laneIdOfMode", () => {
  it("maps recorded positionModes to lanes, defaulting unknown/null to normal", () => {
    expect(laneIdOfMode("launch")).toBe("launch");
    expect(laneIdOfMode("fallen-angel")).toBe("fallen-angel");
    expect(laneIdOfMode("hot-window")).toBe("hot-window");
    expect(laneIdOfMode(null)).toBe("normal");
    expect(laneIdOfMode(undefined)).toBe("normal");
    expect(laneIdOfMode("something-else")).toBe("normal");
  });
});

describe("prospectiveLaneId", () => {
  it("applies branch precedence hot-window > fallen-angel > launch > normal", () => {
    expect(prospectiveLaneId({ hotLaneOwnsPool: true, isFallenAngel: true, isLaunch: true })).toBe(
      "hot-window",
    );
    expect(prospectiveLaneId({ hotLaneOwnsPool: false, isFallenAngel: true, isLaunch: true })).toBe(
      "fallen-angel",
    );
    expect(
      prospectiveLaneId({ hotLaneOwnsPool: false, isFallenAngel: false, isLaunch: true }),
    ).toBe("launch");
    expect(
      prospectiveLaneId({ hotLaneOwnsPool: false, isFallenAngel: false, isLaunch: false }),
    ).toBe("normal");
  });
});
