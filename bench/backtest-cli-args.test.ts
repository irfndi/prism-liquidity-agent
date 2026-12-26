import { describe, expect, it } from "vitest";
import { parseArgs } from "../ops/backtest.js";

describe("backtest CLI argument validation", () => {
  it("rejects unknown or missing values instead of silently ignoring the flag", () => {
    expect(() => parseArgs(["--source", "replai"])).toThrow(/Invalid --source value/);
    expect(() => parseArgs(["--source"])).toThrow(/Invalid --source value/);
    expect(() => parseArgs(["--days"])).toThrow(/Invalid --days value/);
    expect(() => parseArgs(["--pools"])).toThrow(/Invalid --pools value/);
    expect(() => parseArgs(["--db"])).toThrow(/Invalid --db value/);
    expect(() => parseArgs(["--seed"])).toThrow(/Invalid --seed value/);
  });

  it("keeps accepting valid flag values", () => {
    expect(parseArgs(["--source", "replay", "--days", "3", "--db", "x.db"]).source).toBe("replay");
    expect(parseArgs(["--seed", "7"]).seed).toBe(7);
  });
});
