import { describe, it, expect } from "vitest";
import { extractStatusJson, parseWatchStatus } from "../cli/watch.js";

describe("extractStatusJson + parseWatchStatus", () => {
  it("extracts the JSON object after log noise and decodes the domain view", () => {
    const payload = {
      running: true,
      dbPath: "/tmp/prism.db",
      portfolio: { totalUnrealizedPnlUsd: 12.5, totalUnrealizedPnlPct: 3.1 },
      positions: [
        {
          poolName: "SOL/USDC",
          currentValueUsd: 412.5,
          unrealizedPnlUsd: 12.5,
          unrealizedPnlPct: 3.1,
          age: "2h",
          outOfRangeSince: null,
        },
      ],
      recentDecisions: [{ action: "ENTER", pool: "abc", confidence: 0.85, executed: true }],
    };
    const text = `2026-12-10T12:00:00Z [INFO] boot\n${JSON.stringify(payload, null, 2)}\n`;
    const json = extractStatusJson(text);
    expect(json).not.toBeNull();
    const status = json !== null ? parseWatchStatus(json) : null;
    expect(status?.running).toBe(true);
    expect(status?.positions[0]?.outOfRange).toBe(false);
    expect(status?.totalUnrealizedPnlUsd).toBe(12.5);
  });

  it("returns null for non-JSON output and non-object payloads", () => {
    expect(extractStatusJson("boom")).toBeNull();
    expect(parseWatchStatus("nope")).toBeNull();
    expect(parseWatchStatus([1, 2])).toBeNull();
  });
});
