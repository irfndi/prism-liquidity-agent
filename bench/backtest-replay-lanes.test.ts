/**
 * Replay lane-scope guard: opt-in live lanes the replay driver does not model
 * must never be silently ignored when the effective config enables them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearConfigWarnings } from "../engine/config-service.js";
import { runBacktest } from "../ops/backtest.js";
import { loadLiveBacktestConfig } from "../ops/backtest/replay-config.js";
import {
  detectEnabledUnmodeledReplayLanes,
  formatUnmodeledReplayLanesMessage,
  UNMODELED_REPLAY_LANES,
} from "../ops/backtest/replay-lanes.js";

const POOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function allLaneFlags(value: boolean) {
  return {
    fallenAngelEnabled: value,
    supportRangeEnabled: value,
    bonusStageEnabled: value,
    tpRearmEnabled: value,
    marketScanRotationEnabled: value,
    normalLaneRotationEnabled: value,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  clearConfigWarnings();
});

describe("backtest unmodeled replay lanes guard", () => {
  it("detects enabled unmodeled lanes in stable declaration order", () => {
    expect(detectEnabledUnmodeledReplayLanes({})).toEqual([]);
    expect(detectEnabledUnmodeledReplayLanes(allLaneFlags(false))).toEqual([]);
    expect(
      detectEnabledUnmodeledReplayLanes(allLaneFlags(true)).map((lane) => lane.envVar),
    ).toEqual(UNMODELED_REPLAY_LANES.map((lane) => lane.envVar));
    const picked = detectEnabledUnmodeledReplayLanes({
      fallenAngelEnabled: true,
      bonusStageEnabled: true,
    });
    expect(picked.map((lane) => lane.envVar)).toEqual([
      "FALLEN_ANGEL_ENABLED",
      "BONUS_STAGE_ENABLED",
    ]);
  });

  it("classifies each unmodeled lane by its replay blocker", () => {
    const byEnv = new Map(UNMODELED_REPLAY_LANES.map((lane) => [lane.envVar, lane]));
    expect(byEnv.get("FALLEN_ANGEL_ENABLED")?.blocker).toBe("external-signal");
    expect(byEnv.get("SUPPORT_RANGE_ENABLED")?.blocker).toBe("external-signal");
    expect(byEnv.get("BONUS_STAGE_ENABLED")?.blocker).toBe("external-signal");
    expect(byEnv.get("MARKET_SCAN_ROTATION_ENABLED")?.blocker).toBe("portfolio-geometry");
    expect(byEnv.get("NORMAL_LANE_ROTATION_ENABLED")?.blocker).toBe("portfolio-geometry");
    for (const lane of UNMODELED_REPLAY_LANES) expect(lane.reason.length).toBeGreaterThan(20);
  });

  it("builds an actionable refusal for replay and a warning for synthetic", () => {
    const lanes = detectEnabledUnmodeledReplayLanes({
      fallenAngelEnabled: true,
      supportRangeEnabled: true,
    });
    const replayMessage = formatUnmodeledReplayLanesMessage(lanes, "replay");
    expect(replayMessage).toContain("Replay refuses to run");
    expect(replayMessage).toContain("FALLEN_ANGEL_ENABLED");
    expect(replayMessage).toContain("SUPPORT_RANGE_ENABLED");
    expect(replayMessage).toContain("isolated replay config directory");
    expect(replayMessage).toContain("local calibration exercise");
    expect(replayMessage).not.toContain("docs/replay-calibration.md");

    const syntheticMessage = formatUnmodeledReplayLanesMessage(lanes, "synthetic");
    expect(syntheticMessage).toContain("synthetic results measure the baseline");
    expect(syntheticMessage).toContain("FALLEN_ANGEL_ENABLED");
    expect(syntheticMessage).toContain("local calibration exercise");
    expect(syntheticMessage).not.toContain("docs/replay-calibration.md");

    expect(formatUnmodeledReplayLanesMessage([], "replay")).toBeNull();
    expect(formatUnmodeledReplayLanesMessage([], "synthetic")).toBeNull();
  });

  it("treats the hot-window single-sided SOL bid lane as modeled", () => {
    const solBidFlags = { fallenAngelEnabled: false, hotWindowSingleSidedSolEnabled: true };
    expect(detectEnabledUnmodeledReplayLanes(solBidFlags)).toEqual([]);
    expect(UNMODELED_REPLAY_LANES.map((lane) => lane.envVar)).not.toContain(
      "HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED",
    );
  });

  it("treats the normal-lane TP target + TP re-arm as modeled", () => {
    const tpFlags = {
      fallenAngelEnabled: false,
      takeProfitEnabled: true,
      tpRearmEnabled: true,
    };
    expect(detectEnabledUnmodeledReplayLanes(tpFlags)).toEqual([]);
    expect(UNMODELED_REPLAY_LANES.map((lane) => lane.envVar)).not.toContain("TP_REARM_ENABLED");
  });

  it("treats the bid-ask flip and paper SOL deep-bid research lanes as modeled", () => {
    const flags = {
      fallenAngelEnabled: false,
      bidaskFlipEnabled: true,
      solBidResearchEnabled: true,
    };
    expect(detectEnabledUnmodeledReplayLanes(flags)).toEqual([]);
    const unmodeled = UNMODELED_REPLAY_LANES.map((lane) => lane.envVar);
    expect(unmodeled).not.toContain("BIDASK_FLIP_ENABLED");
    expect(unmodeled).not.toContain("SOL_BID_RESEARCH_ENABLED");
  });

  it("treats the normal-lane below-spot BidAsk entry as modeled", () => {
    const flags = {
      fallenAngelEnabled: false,
      normalEntryBelowSpotBidaskEnabled: true,
    };
    expect(detectEnabledUnmodeledReplayLanes(flags)).toEqual([]);
    expect(UNMODELED_REPLAY_LANES.map((lane) => lane.envVar)).not.toContain(
      "NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED",
    );
  });

  it("forwards the below-spot BidAsk lane knobs through the live backtest defaults", async () => {
    vi.stubEnv("NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED", "true");
    vi.stubEnv("NORMAL_BIDASK_RUNAWAY_PCT", "12");
    const live = await loadLiveBacktestConfig();
    expect(live.defaults.normalEntryBelowSpotBidaskEnabled).toBe(true);
    expect(live.defaults.normalBidaskRunawayPct).toBe(12);
    expect(live.unmodeledLanes).toEqual([]);
  });

  it("loads enabled lane flags from the effective config", async () => {
    vi.stubEnv("FALLEN_ANGEL_ENABLED", "true");
    const live = await loadLiveBacktestConfig();
    expect(live.unmodeledLanes.map((lane) => lane.envVar)).toEqual(["FALLEN_ANGEL_ENABLED"]);
    expect(live.defaults.minFeeIlRatio).toBeDefined();
  });

  it("forwards ENTRY_VOLUME_AUTH_MIN through the live backtest defaults", async () => {
    vi.stubEnv("VOLUME_AUTH_THRESHOLD", "0.7");
    vi.stubEnv("ENTRY_VOLUME_AUTH_MIN", "0.95");
    const live = await loadLiveBacktestConfig();
    expect(live.defaults.entryVolumeAuthMin).toBe(0.95);
    expect(live.defaults.volumeAuthThreshold).toBe(0.7);
  });

  it("refuses --source replay when the loaded config enables an unmodeled lane", async () => {
    vi.stubEnv("FALLEN_ANGEL_ENABLED", "true");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        runBacktest(["--source", "replay", "--days", "1", "--pools", POOL, "--db", ":memory:"]),
      ).rejects.toThrow(/Replay refuses to run with enabled unmodeled lane.*FALLEN_ANGEL_ENABLED/s);
      const logged = warnSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(logged).toContain("FALLEN_ANGEL_ENABLED");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("warns and still runs synthetic sweeps with lane flags enabled (baseline-only results)", async () => {
    vi.stubEnv("BONUS_STAGE_ENABLED", "true");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await runBacktest([
        "--source",
        "synthetic",
        "--days",
        "1",
        "--pools",
        POOL,
        "--seed",
        "7",
        "--json",
      ]);
      const logged = warnSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(logged).toContain("BONUS_STAGE_ENABLED");
      expect(logged).toContain("synthetic results measure the baseline");
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      logSpy.mockRestore();
    }
  }, 30_000);
});
