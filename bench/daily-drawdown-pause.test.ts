import { describe, expect, it } from "vitest";
import {
  decideDailyDrawdownPass,
  type DailyDrawdownPassInput,
} from "../engine/daily-drawdown-pause.js";
import { shouldAutoResolveDailyDrawdownPause } from "../engine/autonomous-runtime.js";

function input(overrides: Partial<DailyDrawdownPassInput> = {}): DailyDrawdownPassInput {
  return {
    pauseStatus: "daily_drawdown",
    mode: "live",
    dailyDrawdownPct: 99,
    maxDailyDrawdownPct: 5,
    dayRolledOver: false,
    ...overrides,
  };
}

describe("daily_drawdown latch pass", () => {
  it("shadow does not resolve while the drawdown is still breached", () => {
    expect(
      shouldAutoResolveDailyDrawdownPause({
        mode: "shadow",
        dailyDrawdownPct: 99,
        maxDailyDrawdownPct: 5,
        dayRolledOver: false,
      }),
    ).toBe(false);

    const breached = decideDailyDrawdownPass(input({ mode: "shadow" }));
    expect(breached).toEqual({ resolve: false, arm: false });

    const recovered = decideDailyDrawdownPass(input({ mode: "shadow", dailyDrawdownPct: 4 }));
    expect(recovered).toEqual({ resolve: true, arm: false });
  });

  it("never resolves and arms in the same pass (no resolve→arm toggle)", () => {
    const modes = ["shadow", "canary", "live", "off"] as const;
    const drawdowns = [0, 4, 5, 99];
    const statuses = ["none", "daily_drawdown", "other"] as const;
    for (const mode of modes) {
      for (const dailyDrawdownPct of drawdowns) {
        for (const pauseStatus of statuses) {
          for (const dayRolledOver of [false, true]) {
            const decision = decideDailyDrawdownPass(
              input({ mode, dailyDrawdownPct, pauseStatus, dayRolledOver }),
            );
            expect(
              decision.resolve && decision.arm,
              `toggle: mode=${mode} dd=${dailyDrawdownPct} status=${pauseStatus} rollover=${dayRolledOver}`,
            ).toBe(false);
          }
        }
      }
    }
  });

  it("re-arms a persistent breach only on a LATER pass", () => {
    // Canary rollover resolves even while breached; the same pass must not
    // re-arm. The next pass (pause no longer active) may arm again.
    const rollover = decideDailyDrawdownPass(
      input({ mode: "canary", dayRolledOver: true, dailyDrawdownPct: 15 }),
    );
    expect(rollover).toEqual({ resolve: true, arm: false });

    const nextPass = decideDailyDrawdownPass(
      input({ mode: "canary", pauseStatus: "none", dailyDrawdownPct: 15 }),
    );
    expect(nextPass).toEqual({ resolve: false, arm: true });
  });

  it("does not arm while another pause is active or the breach cleared", () => {
    expect(decideDailyDrawdownPass(input({ pauseStatus: "other" }))).toEqual({
      resolve: false,
      arm: false,
    });
    expect(decideDailyDrawdownPass(input({ pauseStatus: "none", dailyDrawdownPct: 4 }))).toEqual({
      resolve: false,
      arm: false,
    });
    expect(decideDailyDrawdownPass(input({ pauseStatus: "none" }))).toEqual({
      resolve: false,
      arm: true,
    });
  });

  it("keeps the SOL breach latched when the SOL drawdown is unknown", () => {
    const decision = decideDailyDrawdownPass(
      input({
        mode: "live",
        pauseStatus: "daily_drawdown",
        dailyDrawdownPct: 0,
        solDailyDrawdownEnabled: true,
        maxSolDailyDrawdownPct: 5,
        solDailyDrawdownPct: null,
      }),
    );
    expect(decision).toEqual({ resolve: false, arm: false });
  });
});
