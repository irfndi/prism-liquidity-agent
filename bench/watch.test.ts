import { describe, it, expect } from "vitest";
import { extractStatusJson, formatWatchDashboard, parseWatchStatus } from "../cli/watch.js";

const NOW = new Date("2026-12-10T12:00:00.000Z");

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

describe("formatWatchDashboard", () => {
  it("renders engine, portfolio, positions, and decisions", () => {
    const frame = formatWatchDashboard(
      {
        running: true,
        dbPath: "/tmp/prism.db",
        totalUnrealizedPnlUsd: 12.5,
        totalUnrealizedPnlPct: 3.1,
        positions: [
          {
            poolName: "SOL/USDC",
            currentValueUsd: 412.5,
            unrealizedPnlUsd: 12.5,
            unrealizedPnlPct: 3.1,
            age: "2h",
            outOfRange: false,
          },
          {
            poolName: "BONK/SOL",
            currentValueUsd: 90,
            unrealizedPnlUsd: -10,
            unrealizedPnlPct: -10,
            age: "1d",
            outOfRange: true,
          },
        ],
        recentDecisions: [
          {
            action: "ENTER",
            pool: "7xKxPoolAddressExample111111111111",
            confidence: 0.85,
            executed: true,
          },
        ],
      },
      { color: false, intervalSec: 10, now: NOW },
    );
    expect(frame).toContain("Engine: running");
    expect(frame).toContain("Unrealized: +$12.50 (+3.1%) · Open positions: 2");
    expect(frame).toContain("SOL/USDC");
    expect(frame).toContain("BONK/SOL");
    expect(frame).toContain("OOR");
    expect(frame).toContain("ENTER");
    expect(frame).toContain("85%");
    expect(frame).not.toContain("\x1b[");
  });

  it("degrades gracefully on null payloads", () => {
    const frame = formatWatchDashboard(null, { color: false, intervalSec: 5, now: NOW });
    expect(frame).toContain("Status payload unavailable");
  });
});
