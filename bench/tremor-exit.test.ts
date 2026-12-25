/**
 * Repeated-tremor bounce-exit (`engine/tremor-exit.ts`).
 *
 * Replays the HELP-SOL live loss: three −7.5%…−8% flash-dump tremors over
 * 15 minutes, a bounce to −2% (where the slow scan logged HOLD), then the
 * −2% → −13% cliff. The tremor gate must exit at the −2% bounce.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
  DEFAULT_TREMOR_EXIT_DROP_PCT,
  DEFAULT_TREMOR_EXIT_MIN_DROPS,
  TREMOR_EXIT_WINDOW_MS,
  TremorTracker,
  evaluateTremorStep,
  type TremorExitConfig,
  type TremorPositionState,
} from "../engine/tremor-exit.js";
import { exitReasonTag } from "../engine/exit-reason.js";

const DEFAULT_CONFIG: TremorExitConfig = {
  minDrops: DEFAULT_TREMOR_EXIT_MIN_DROPS,
  dropPct: DEFAULT_TREMOR_EXIT_DROP_PCT,
  bouncePct: DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
};

const T0 = 1_700_000_000_000;
const MIN = 60_000;

function step(
  state: TremorPositionState | null,
  pnlPct: number,
  nowMs: number,
  config: TremorExitConfig = DEFAULT_CONFIG,
) {
  return evaluateTremorStep({ state, pnlPct, nowMs, config });
}

describe("tremor exit — HELP-SOL repeated-tremor bounce sequence", () => {
  it("exits cleanly at the −2.0% bounce after three −7.5%…−8% tremors", () => {
    // 00:43 −7.5%, 00:46 −7.8%, 00:58 −7.6%, 01:04 −2.0%.
    const tracker = new TremorTracker();
    const t1 = T0;
    const t2 = T0 + 3 * MIN;
    const t3 = T0 + 15 * MIN;
    const t4 = T0 + 21 * MIN;

    const v1 = tracker.evaluate("help-sol", -0.075, t1, DEFAULT_CONFIG);
    expect(v1.exit).toBe(false);
    expect(v1.armed).toBe(true); // severe single dip (−7.5% ≤ −750 bps)
    expect(v1.tremorCount).toBe(1);
    expect(v1.pnlBps).toBe(-750);

    const v2 = tracker.evaluate("help-sol", -0.078, t2, DEFAULT_CONFIG);
    expect(v2.exit).toBe(false);
    expect(v2.tremorCount).toBe(1); // prolonged dip counts ONCE
    expect(v2.pnlBps).toBe(-780);

    const v3 = tracker.evaluate("help-sol", -0.076, t3, DEFAULT_CONFIG);
    expect(v3.exit).toBe(false);
    expect(v3.tremorCount).toBe(1);
    expect(v3.pnlBps).toBe(-760);

    const v4 = tracker.evaluate("help-sol", -0.02, t4, DEFAULT_CONFIG);
    expect(v4.exit).toBe(true);
    expect(v4.reason).toBe("bounce");
    expect(v4.reasoning).not.toBeNull();
    expect(exitReasonTag(v4.reasoning)).toBe("tremor-exit");
    expect(v4.reasoning).toContain("bounce");

    tracker.clear("help-sol");
    expect(tracker.get("help-sol")).toBeUndefined();
  });

  it("counts a single prolonged dip as ONE tremor, not multiple tremors on consecutive polls", () => {
    const tracker = new TremorTracker();
    const v1 = tracker.evaluate("p1", -0.06, T0, DEFAULT_CONFIG);
    expect(v1.tremorCount).toBe(1);
    expect(v1.armed).toBe(false); // −6% is not severe (−7.5%) and minDrops=2
    const v2 = tracker.evaluate("p1", -0.062, T0 + 30_000, DEFAULT_CONFIG);
    expect(v2.tremorCount).toBe(1);
    expect(v2.exit).toBe(false);
    const v3 = tracker.evaluate("p1", -0.07, T0 + 60_000, DEFAULT_CONFIG);
    expect(v3.tremorCount).toBe(1);
    expect(v3.exit).toBe(false);

    // Recovery above rearm (−3.5%) rearms the dip hysteresis, then a second
    // fresh crossing counts tremor #2.
    const v4 = tracker.evaluate("p1", -0.03, T0 + 120_000, DEFAULT_CONFIG);
    expect(v4.tremorCount).toBe(1);
    expect(v4.armed).toBe(false);
    const v5 = tracker.evaluate("p1", -0.06, T0 + 180_000, DEFAULT_CONFIG);
    expect(v5.tremorCount).toBe(2);
    expect(v5.armed).toBe(true);
    expect(v5.exit).toBe(false); // arming tick itself does not exit
    const v6 = tracker.evaluate("p1", -0.02, T0 + 240_000, DEFAULT_CONFIG);
    expect(v6.exit).toBe(true);
    expect(v6.reason).toBe("bounce");
  });

  it("arms immediately on a severe single dip even when minDrops is higher", () => {
    const config: TremorExitConfig = { ...DEFAULT_CONFIG, minDrops: 3 };
    const tracker = new TremorTracker();
    const dip = tracker.evaluate("severe", -0.075, T0, config);
    expect(dip.exit).toBe(false);
    expect(dip.armed).toBe(true);
    expect(dip.tremorCount).toBe(1);
    const bounce = tracker.evaluate("severe", -0.02, T0 + MIN, config);
    expect(bounce.exit).toBe(true);
    expect(bounce.reason).toBe("bounce");
  });

  it("exits rebreak when price recovers above rearm and then breaks below the rebreak floor", () => {
    const tracker = new TremorTracker();
    // Two separated tremors arm the gate (neither severe: −6% each).
    tracker.evaluate("rb", -0.06, T0, DEFAULT_CONFIG);
    tracker.evaluate("rb", -0.03, T0 + MIN, DEFAULT_CONFIG);
    const armed = tracker.evaluate("rb", -0.06, T0 + 2 * MIN, DEFAULT_CONFIG);
    expect(armed.armed).toBe(true);
    expect(armed.exit).toBe(false);
    // Recover above rearm (−3.5%), then break back to −6.0% (≤ rebreak −6.0%).
    tracker.evaluate("rb", -0.03, T0 + 3 * MIN, DEFAULT_CONFIG);
    const rebreak = tracker.evaluate("rb", -0.06, T0 + 4 * MIN, DEFAULT_CONFIG);
    expect(rebreak.exit).toBe(true);
    expect(rebreak.reason).toBe("rebreak");
    expect(exitReasonTag(rebreak.reasoning)).toBe("tremor-exit");
  });

  it("exits rebreak on a third fresh dip at/below the drop floor", () => {
    const tracker = new TremorTracker();
    tracker.evaluate("rb3", -0.06, T0, DEFAULT_CONFIG);
    tracker.evaluate("rb3", -0.03, T0 + MIN, DEFAULT_CONFIG);
    const armed = tracker.evaluate("rb3", -0.06, T0 + 2 * MIN, DEFAULT_CONFIG);
    expect(armed.armed).toBe(true);
    tracker.evaluate("rb3", -0.03, T0 + 3 * MIN, DEFAULT_CONFIG);
    // Third tremor crossing at −5.0% (drop floor) triggers rebreak via count.
    const rebreak = tracker.evaluate("rb3", -0.05, T0 + 4 * MIN, DEFAULT_CONFIG);
    expect(rebreak.exit).toBe(true);
    expect(rebreak.reason).toBe("rebreak");
  });

  it("does not bounce-exit before reaching the bounce ceiling (−2.5%)", () => {
    const tracker = new TremorTracker();
    tracker.evaluate("ceil", -0.075, T0, DEFAULT_CONFIG);
    const almost = tracker.evaluate("ceil", -0.0251, T0 + MIN, DEFAULT_CONFIG);
    expect(almost.exit).toBe(false);
    const atCeiling = tracker.evaluate("ceil", -0.025, T0 + 2 * MIN, DEFAULT_CONFIG);
    expect(atCeiling.exit).toBe(true);
    expect(atCeiling.reason).toBe("bounce");
  });

  it("prunes tremors and severe hits outside the 45-minute window", () => {
    const tracker = new TremorTracker();
    tracker.evaluate("window", -0.06, T0, DEFAULT_CONFIG);
    // Recover above rearm so the next dip is a fresh crossing, then return
    // after the 45-minute window: the first tremor has expired, so this is
    // only tremor #1.
    tracker.evaluate("window", -0.03, T0 + MIN, DEFAULT_CONFIG);
    const later = tracker.evaluate(
      "window",
      -0.06,
      T0 + TREMOR_EXIT_WINDOW_MS + MIN,
      DEFAULT_CONFIG,
    );
    expect(later.tremorCount).toBe(1);
    expect(later.armed).toBe(false);
    expect(later.exit).toBe(false);

    // Severe anchor also expires: no armed bounce exit after the window.
    const severe = new TremorTracker();
    severe.evaluate("severe-expire", -0.075, T0, DEFAULT_CONFIG);
    const afterWindow = severe.evaluate(
      "severe-expire",
      -0.02,
      T0 + TREMOR_EXIT_WINDOW_MS + 1,
      DEFAULT_CONFIG,
    );
    expect(afterWindow.exit).toBe(false);
  });

  it("is disabled when minDrops <= 0", () => {
    for (const minDrops of [0, -1, Number.NaN]) {
      const config: TremorExitConfig = { ...DEFAULT_CONFIG, minDrops };
      const first = step(null, -0.075, T0, config);
      expect(first.exit).toBe(false);
      expect(first.reason).toBeNull();
      const bounce = step(first.state, -0.02, T0 + MIN, config);
      expect(bounce.exit).toBe(false);
    }
  });

  it("fails closed on non-finite pnlPct / nowMs without corrupting state", () => {
    const seeded = step(null, -0.06, T0, DEFAULT_CONFIG);
    expect(seeded.tremorCount).toBe(1);
    for (const bad of [
      step(seeded.state, Number.NaN, T0 + MIN),
      step(seeded.state, Number.POSITIVE_INFINITY, T0 + MIN),
      step(seeded.state, -0.075, Number.NaN),
      step(seeded.state, -0.075, Number.POSITIVE_INFINITY),
    ]) {
      expect(bad.exit).toBe(false);
      expect(bad.reason).toBeNull();
      expect(bad.state).toEqual(seeded.state);
    }
    // Tracker keeps the prior state after an invalid observation.
    const tracker = new TremorTracker();
    tracker.evaluate("bad", -0.06, T0, DEFAULT_CONFIG);
    const before = tracker.get("bad");
    const invalid = tracker.evaluate("bad", Number.NaN, T0 + MIN, DEFAULT_CONFIG);
    expect(invalid.exit).toBe(false);
    expect(tracker.get("bad")).toEqual(before);
  });

  it("prunes tracker state for closed positions", () => {
    const tracker = new TremorTracker();
    tracker.evaluate("open", -0.06, T0, DEFAULT_CONFIG);
    tracker.evaluate("closed", -0.06, T0, DEFAULT_CONFIG);
    tracker.prune(new Set(["open"]));
    expect(tracker.get("open")).toBeDefined();
    expect(tracker.get("closed")).toBeUndefined();
  });
});
