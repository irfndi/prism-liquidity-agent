// oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-parameters -- test-side synthetic gate stubs: constructing the full LiveProgramRuntime/LivePoolFrame graphs for two pure gate calls is unnecessary; every field read by the gates is explicitly enumerated in the fixtures.
/**
 * Opt-in payoff-ratio guards (Dec 1–27 live forensic audit):
 *
 *  1. `EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO` — the normal-lane
 *     `[expected-profit]` ENTER gate must also cover
 *     `ratio × positionSizeUsd × effectiveLossCapPct` (the dollars the stop can
 *     actually lose), blocking negative-asymmetry entries. Default 0 = inert.
 *  2. `POSITION_LOSS_CAP_CONFIRM_POLLS` — the 30 s watchdog loss cap must
 *     persist for N consecutive breach polls (default 1 = immediate exit,
 *     byte-identical) so single-tick wicks are not sold at local bottoms, with
 *     a 1.5× extreme-crash bypass so a real rug never waits a poll.
 *
 * Failure modes enumerated before the assertions:
 *  - ratio 0 (or a zero loss cap, or a non-positive ticket) still changes a
 *    decision — it must not;
 *  - a ratio block is not audited / does not name actual vs required net;
 *  - the single-sided dedicated cap is ignored for single-sided entry shapes;
 *  - confirmation 1 no longer fires immediately, or a healthy poll does not
 *    reset the streak, or the severe bypass waits;
 *  - the knobs are missing from the env loader, KNOWN_CONFIG_KEYS, the DB
 *    sidecar, or clamp outside their documented bounds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import {
  ConfigService,
  ConfigLive,
  KNOWN_CONFIG_KEYS,
  clearConfigWarnings,
  configWarnings,
} from "../engine/config-service.js";
import { findDbConfigSpec, parseDbConfigValue } from "../engine/db-config.js";
import {
  confirmLossCapBreach,
  evaluateRiskRewardPayoff,
  isSeverePositionLossCapBreach,
} from "../engine/position-loss-cap.js";
import { evaluateExpectedProfitGate } from "../engine/cycle/entry-economic-gates.js";
import type { AppConfig } from "../engine/config-service.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import { asOwner, makeDatapiStats, makePool } from "./helpers.js";

const POOL = "PoolPayoffRatioGuards1111111111111111111111111";

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

beforeEach(() => {
  clearConfigWarnings();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("evaluateRiskRewardPayoff (pure)", () => {
  it("is inert at ratio 0 even when the expected net is negative", () => {
    expect(
      evaluateRiskRewardPayoff({
        expectedNetUsd: -3,
        positionSizeUsd: 50,
        effectiveLossCapPct: 0.1,
        minRiskRewardRatio: 0,
      }),
    ).toEqual({ blocked: false });
  });

  it("is inert with a zero loss cap, a zero ticket, or an unmeasurable expected net", () => {
    expect(
      evaluateRiskRewardPayoff({
        expectedNetUsd: -1,
        positionSizeUsd: 50,
        effectiveLossCapPct: 0,
        minRiskRewardRatio: 2,
      }),
    ).toEqual({ blocked: false });
    expect(
      evaluateRiskRewardPayoff({
        expectedNetUsd: -1,
        positionSizeUsd: 0,
        effectiveLossCapPct: 0.1,
        minRiskRewardRatio: 2,
      }),
    ).toEqual({ blocked: false });
    expect(
      evaluateRiskRewardPayoff({
        expectedNetUsd: Number.NaN,
        positionSizeUsd: 50,
        effectiveLossCapPct: 0.1,
        minRiskRewardRatio: 2,
      }),
    ).toEqual({ blocked: false });
  });

  it("blocks negative asymmetry and reports stop risk + required net", () => {
    // $50 ticket at a 10% stop risks $5; a 0.5 ratio requires $2.50.
    const verdict = evaluateRiskRewardPayoff({
      expectedNetUsd: 1,
      positionSizeUsd: 50,
      effectiveLossCapPct: 0.1,
      minRiskRewardRatio: 0.5,
    });
    expect(verdict).toEqual({ blocked: true, stopRiskUsd: 5, requiredNetUsd: 2.5 });
  });

  it("passes at equality (blocks only strictly below the required net)", () => {
    expect(
      evaluateRiskRewardPayoff({
        expectedNetUsd: 2.5,
        positionSizeUsd: 50,
        effectiveLossCapPct: 0.1,
        minRiskRewardRatio: 0.5,
      }),
    ).toEqual({ blocked: false });
  });

  it("clamps the loss cap at a full loss", () => {
    const verdict = evaluateRiskRewardPayoff({
      expectedNetUsd: 0,
      positionSizeUsd: 10,
      effectiveLossCapPct: 1.5,
      minRiskRewardRatio: 1,
    });
    expect(verdict).toEqual({ blocked: true, stopRiskUsd: 10, requiredNetUsd: 10 });
  });
});

describe("confirmLossCapBreach (pure streak tracker)", () => {
  it("fires immediately at confirmPolls <= 1 and clears on a healthy poll", () => {
    const streaks = new Map<string, number>();
    expect(confirmLossCapBreach(streaks, "p", true, 1)).toEqual({
      fire: true,
      streak: 1,
      pending: false,
    });
    expect(confirmLossCapBreach(streaks, "p", false, 1)).toEqual({
      fire: false,
      streak: 0,
      pending: false,
    });
    expect(streaks.has("p")).toBe(false);
  });

  it("requires consecutive breach polls at confirmPolls 2 and resets on a healthy poll", () => {
    const streaks = new Map<string, number>();
    expect(confirmLossCapBreach(streaks, "p", true, 2)).toEqual({
      fire: false,
      streak: 1,
      pending: true,
    });
    expect(confirmLossCapBreach(streaks, "p", true, 2)).toEqual({
      fire: true,
      streak: 2,
      pending: false,
    });
    // One healthy poll (mark recovered above the floor) resets the proof.
    expect(confirmLossCapBreach(streaks, "p", false, 2)).toEqual({
      fire: false,
      streak: 0,
      pending: false,
    });
    expect(confirmLossCapBreach(streaks, "p", true, 2)).toEqual({
      fire: false,
      streak: 1,
      pending: true,
    });
  });

  it("caps the tracked streak at the required poll count", () => {
    const streaks = new Map<string, number>();
    for (let i = 0; i < 5; i += 1) confirmLossCapBreach(streaks, "p", true, 3);
    expect(streaks.get("p")).toBe(3);
  });

  it("bypasses confirmation on a severe breach at any confirmPolls", () => {
    const streaks = new Map<string, number>();
    expect(confirmLossCapBreach(streaks, "p", true, 5, true)).toEqual({
      fire: true,
      streak: 1,
      pending: false,
    });
    // Defensive: an independently severe observation fires without `breached`.
    expect(confirmLossCapBreach(streaks, "q", false, 5, true).fire).toBe(true);
  });

  it("treats a non-finite poll count as immediate (fail-safe to today's behavior)", () => {
    expect(confirmLossCapBreach(new Map(), "p", true, Number.NaN).fire).toBe(true);
  });
});

describe("isSeverePositionLossCapBreach", () => {
  const base = {
    depositedUsd: 1_000,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    maxLossPct: 0.1,
  } as const;

  it("requires 1.5× the configured cap (−15% on a −10% cap)", () => {
    expect(isSeverePositionLossCapBreach({ ...base, currentValueUsd: 851 })).toBe(false);
    expect(isSeverePositionLossCapBreach({ ...base, currentValueUsd: 850 })).toBe(true);
  });

  it("never fabricates severity from an unpriceable basis or a disabled cap", () => {
    expect(isSeverePositionLossCapBreach({ ...base, currentValueUsd: Number.NaN })).toBe(false);
    expect(isSeverePositionLossCapBreach({ ...base, currentValueUsd: 0, maxLossPct: 0 })).toBe(
      false,
    );
  });
});

interface GateStub {
  readonly rt: LiveProgramRuntime;
  readonly frame: LivePoolFrame;
  readonly recorded: Array<unknown>;
}

function makeGateStub(options: {
  readonly config?: Partial<AppConfig>;
  readonly singleSided?: "x" | "y" | null;
}): GateStub {
  const recorded: Array<unknown> = [];
  const config = {
    runnerSwapCostPct: 0.005,
    feeCaptureHarvestCostUsd: 0.01,
    feeCaptureConversionCostPct: 0.05,
    harvestTxCostUsdEst: 0.001,
    scanIntervalMs: 600_000,
    minYieldExitAgeMs: 43_200_000,
    minRebalanceIntervalMs: 86_400_000,
    expectedProfitMinNetUsd: 0,
    paperTrading: true,
    maxPositionLossPct: 0.1,
    singleSidedMaxPositionLossPct: 0,
    expectedProfitMinRiskRewardRatio: 0,
    ...options.config,
  };
  const rt = asOwner<LiveProgramRuntime>({
    config,
    resolveEmpiricalTimeInRangePct: () => 1,
    expectedProfitMinNetUsdFor: () => ({ value: 0 }),
    audit: {
      recordDecision: (row: unknown) =>
        Effect.sync(() => {
          recorded.push(row);
        }),
    },
  });
  const frame = asOwner<LivePoolFrame>({
    metrics: { provenance: "datapi" },
    datapiStats: makeDatapiStats({ address: POOL, fees24hUsd: 1_000 }),
    pool: makePool({
      address: POOL,
      tvlUsd: 100_000,
      fees24hUsd: 1_000,
      binStep: 10,
      activeBinId: 5_000,
      statsSource: "datapi",
    }),
    rangeHalfWidth: 15,
    volatilityStddev: 0,
    recentBins: [],
    cycleId: "cycle-payoff-ratio",
    poolAddress: POOL,
    cycleBinArray: undefined,
    resolveSupportRangePlanForPool: () => Effect.succeed(null),
    poolTaDip:
      options.singleSided == null
        ? null
        : { singleSided: options.singleSided, dipOffsetBins: -6, kind: "limit-proxy" },
  });
  return { rt, frame, recorded };
}

describe("[expected-profit] asymmetric payoff ratio (gate integration)", () => {
  it("stays byte-identical at ratio 0", async () => {
    const stub = makeGateStub({});
    const verdict = await Effect.runPromise(
      evaluateExpectedProfitGate(stub.rt, stub.frame, 50, undefined),
    );
    expect(verdict.blocked).toBe(false);
    expect(stub.recorded).toHaveLength(0);
  });

  it("blocks a $50 ticket at a 10% stop when the expected net cannot cover 5× the stop risk", async () => {
    const stub = makeGateStub({ config: { expectedProfitMinRiskRewardRatio: 5 } });
    const verdict = await Effect.runPromise(
      evaluateExpectedProfitGate(stub.rt, stub.frame, 50, undefined),
    );
    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) {
      expect(verdict.reason).toContain("[expected-profit]");
      expect(verdict.reason).toContain("[risk-reward]");
      expect(verdict.reason).toContain("stop risk $5.00");
      expect(verdict.reason).toContain("required $25.00");
      expect(verdict.reason).toContain("10% loss cap");
    }
    expect(stub.recorded).toHaveLength(1);
    const row = stub.recorded[0] as {
      readonly action: string;
      readonly executed: boolean;
      readonly riskResult: { readonly approved: boolean };
    };
    expect(row.action).toBe("ENTER");
    expect(row.executed).toBe(false);
    expect(row.riskResult.approved).toBe(false);
  });

  it("prices the dedicated single-sided cap for a single-sided entry shape", async () => {
    const twoSided = makeGateStub({ config: { expectedProfitMinRiskRewardRatio: 5 } });
    const twoSidedVerdict = await Effect.runPromise(
      evaluateExpectedProfitGate(twoSided.rt, twoSided.frame, 50, undefined),
    );
    const singleSided = makeGateStub({
      config: { expectedProfitMinRiskRewardRatio: 5, singleSidedMaxPositionLossPct: 0.6 },
      singleSided: "y",
    });
    const singleSidedVerdict = await Effect.runPromise(
      evaluateExpectedProfitGate(singleSided.rt, singleSided.frame, 50, undefined),
    );
    expect(twoSidedVerdict.blocked).toBe(true);
    expect(singleSidedVerdict.blocked).toBe(true);
    if (twoSidedVerdict.blocked) expect(twoSidedVerdict.reason).toContain("10% loss cap");
    if (singleSidedVerdict.blocked) {
      expect(singleSidedVerdict.reason).toContain("60% loss cap");
      expect(singleSidedVerdict.reason).toContain("stop risk $30.00");
    }
  });

  it("is inert when the applicable loss cap is disabled", async () => {
    const stub = makeGateStub({
      config: {
        expectedProfitMinRiskRewardRatio: 5,
        maxPositionLossPct: 0,
        singleSidedMaxPositionLossPct: 0,
      },
      singleSided: "y",
    });
    const verdict = await Effect.runPromise(
      evaluateExpectedProfitGate(stub.rt, stub.frame, 50, undefined),
    );
    expect(verdict.blocked).toBe(false);
    expect(stub.recorded).toHaveLength(0);
  });
});

describe("config registration", () => {
  it("registers both knobs alphabetically in KNOWN_CONFIG_KEYS", () => {
    const expected = KNOWN_CONFIG_KEYS.indexOf("EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO");
    expect(expected).toBeGreaterThan(KNOWN_CONFIG_KEYS.indexOf("EXPECTED_PROFIT_MIN_NET_USD"));
    expect(expected).toBeLessThan(KNOWN_CONFIG_KEYS.indexOf("FALLEN_ANGEL_ENABLED"));
    const confirm = KNOWN_CONFIG_KEYS.indexOf("POSITION_LOSS_CAP_CONFIRM_POLLS");
    expect(confirm).toBeGreaterThan(
      KNOWN_CONFIG_KEYS.indexOf("POOL_PNL_KILL_SWITCH_THRESHOLD_USD"),
    );
    expect(confirm).toBeLessThan(KNOWN_CONFIG_KEYS.indexOf("POSITION_RISK_POLL_MS"));
  });

  it("defaults to inert config values (ratio 0, confirm polls 1)", async () => {
    vi.stubEnv("EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO", undefined);
    vi.stubEnv("POSITION_LOSS_CAP_CONFIRM_POLLS", undefined);
    const config = await loadConfig();
    expect(config.expectedProfitMinRiskRewardRatio).toBe(0);
    expect(config.positionLossCapConfirmPolls).toBe(1);
    expect(configWarnings.some((w) => w.name === "EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO")).toBe(
      false,
    );
    expect(configWarnings.some((w) => w.name === "POSITION_LOSS_CAP_CONFIRM_POLLS")).toBe(false);
  });

  it("clamps the ratio to 0–5 and the confirm polls to 1–10 with warnings", async () => {
    vi.stubEnv("EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO", "9");
    const high = await loadConfig();
    expect(high.expectedProfitMinRiskRewardRatio).toBe(5);
    expect(configWarnings).toContainEqual({
      name: "EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO",
      raw: "9",
      applied: "5",
    });

    clearConfigWarnings();
    vi.stubEnv("POSITION_LOSS_CAP_CONFIRM_POLLS", "0");
    const zero = await loadConfig();
    expect(zero.positionLossCapConfirmPolls).toBe(1);
    expect(configWarnings).toContainEqual({
      name: "POSITION_LOSS_CAP_CONFIRM_POLLS",
      raw: "0",
      applied: "1",
    });

    clearConfigWarnings();
    vi.stubEnv("POSITION_LOSS_CAP_CONFIRM_POLLS", "99");
    const highPoll = await loadConfig();
    expect(highPoll.positionLossCapConfirmPolls).toBe(10);

    clearConfigWarnings();
    vi.stubEnv("POSITION_LOSS_CAP_CONFIRM_POLLS", "2.7");
    const fractional = await loadConfig();
    expect(fractional.positionLossCapConfirmPolls).toBe(3);
  });

  it("registers both knobs in the DB sidecar with matching bounds", () => {
    const ratio = findDbConfigSpec("EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO");
    if (ratio === undefined) throw new Error("EXPECTED_PROFIT_MIN_RISK_REWARD_RATIO spec missing");
    expect(ratio.field).toBe("expectedProfitMinRiskRewardRatio");
    expect(ratio.min).toBe(0);
    expect(ratio.max).toBe(5);
    expect(parseDbConfigValue(ratio, "0.4")).toBe(0.4);
    expect(parseDbConfigValue(ratio, "9")).toBe(5);

    const polls = findDbConfigSpec("POSITION_LOSS_CAP_CONFIRM_POLLS");
    if (polls === undefined) throw new Error("POSITION_LOSS_CAP_CONFIRM_POLLS spec missing");
    expect(polls.field).toBe("positionLossCapConfirmPolls");
    expect(polls.min).toBe(1);
    expect(polls.max).toBe(10);
    expect(parseDbConfigValue(polls, "0")).toBe(1);
    expect(parseDbConfigValue(polls, "99")).toBe(10);
  });
});
