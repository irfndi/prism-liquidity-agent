/**
 * Issue #554 Slice 1 tests — pure 8-gate early-token discovery filter and
 * pure wave-riding exit state machine.
 *
 * Failure modes pinned:
 *   - every gate passes at its inclusive boundary, fails just outside it, and
 *     rejects missing / null / NaN / non-finite inputs as `unknown-fail-closed`
 *     with an explicit `unknown:<gate>` reason (never silently passes);
 *   - unmeasured (`heuristic`) stats are rejected by the liquidity gate;
 *   - `allowMintAuthority` is the only way to skip the mint-renounced check;
 *   - wave-riding `floorBps` never decreases across arbitrary trajectories and
 *     tightens once the peak reaches the surge threshold;
 *   - hard-loss-cap exit always wins, even when armed / exhausted / at floor;
 *   - wave exhaustion requires min hold and either flow or volume-decay breach;
 *   - NaN / non-finite / negative prices and invalid deposits return
 *     `hold-unknown` without mutating peak or lowering floor;
 *   - max-hold timeout exits last after safety exits.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EARLY_TOKEN_GATE_CONFIG,
  EARLY_TOKEN_GATE_IDS,
  evaluateEarlyToken8Gates,
  formatEarlyTokenGateSummary,
  type EarlyTokenGateAggregateStatus,
  type EarlyTokenGateConfig,
  type EarlyTokenGateResult,
  type EarlyTokenGateSnapshot,
  type EarlyTokenGateStatus,
  type EarlyTokenGateVerdict,
} from "../engine/early-token-gates.js";
import {
  DEFAULT_WAVE_RIDING_CONFIG,
  createWaveRidingState,
  stepWaveRidingExit,
  type WaveRidingAction,
  type WaveRidingConfig,
  type WaveRidingDetailCode,
  type WaveRidingExitReason,
  type WaveRidingObservation,
  type WaveRidingState,
  type WaveRidingStepStatus,
} from "../engine/wave-riding-exit.js";

const T0 = 1_700_000_000_000;
const MIN = 60_000;

function passingSnapshot(overrides: Partial<EarlyTokenGateSnapshot> = {}): EarlyTokenGateSnapshot {
  return {
    statsSource: "datapi",
    tvlUsd: 20_000,
    mcapUsd: 1_000_000,
    ageMinutes: 120,
    holders: 2_000,
    top10HolderPct: 30,
    freezeDisabled: true,
    mintRenounced: true,
    isBlacklisted: false,
    isSus: false,
    volume24hUsd: 60_000,
    buySellRatio: 1.5,
    tradeCount: 500,
    priceChange1hPct: 5,
    priceChange5mPct: 0,
    ...overrides,
  };
}

const CUSTOM_CONFIG: EarlyTokenGateConfig = {
  minTvlUsd: 5_000,
  minMcapUsd: 50_000,
  maxMcapUsd: 50_000_000,
  minAgeMinutes: 10,
  maxAgeMinutes: 1_440,
  minHolders: 300,
  maxTop10HolderPct: 50,
  allowMintAuthority: false,
  minTurnover: 0.5,
  maxTurnover: 50,
  minBuySellRatio: 1,
  minTradeCount: 100,
  maxPriceChange1hPct: 25,
  minPriceChange5mPct: -10,
};

function gateOf(result: EarlyTokenGateResult, gate: EarlyTokenGateVerdict["gate"]) {
  const found = result.gates.find((verdict) => verdict.gate === gate);
  if (found === undefined) throw new Error(`missing gate ${gate}`);
  return found;
}

describe("early-token 8-gate filter — defaults and happy path", () => {
  it("evaluates all 8 gates in fixed order and passes a healthy snapshot", () => {
    const result = evaluateEarlyToken8Gates(passingSnapshot(), CUSTOM_CONFIG);
    expect(result.gates.map((verdict) => verdict.gate)).toEqual(EARLY_TOKEN_GATE_IDS);
    expect(result.gates.map((verdict) => verdict.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(result.status).toBe("pass");
    expect(result.passed).toBe(true);
    expect(result.failedGates).toEqual([]);
    expect(result.unknownGates).toEqual([]);
    expect(result.reasons).toEqual([]);
    for (const verdict of result.gates) {
      expect(verdict.status).toBe("pass");
      expect(verdict.reasons).toEqual([]);
    }
  });

  it("exports a frozen default config with sane ordering", () => {
    expect(Object.isFrozen(DEFAULT_EARLY_TOKEN_GATE_CONFIG)).toBe(true);
    expect(DEFAULT_EARLY_TOKEN_GATE_CONFIG.minMcapUsd).toBeLessThanOrEqual(
      DEFAULT_EARLY_TOKEN_GATE_CONFIG.maxMcapUsd,
    );
    expect(DEFAULT_EARLY_TOKEN_GATE_CONFIG.minTurnover).toBeLessThanOrEqual(
      DEFAULT_EARLY_TOKEN_GATE_CONFIG.maxTurnover,
    );
  });
});

describe("early-token 8-gate filter — individual gates and boundaries", () => {
  it("gate 1 liquidity: inclusive TVL floor, unmeasured stats fail, missing unknown", () => {
    const atFloor = evaluateEarlyToken8Gates(passingSnapshot({ tvlUsd: 5_000 }), CUSTOM_CONFIG);
    expect(gateOf(atFloor, "liquidity").status).toBe("pass");

    const below = evaluateEarlyToken8Gates(passingSnapshot({ tvlUsd: 4_999.999 }), CUSTOM_CONFIG);
    expect(gateOf(below, "liquidity").status).toBe("fail");
    expect(gateOf(below, "liquidity").reasons).toEqual(["fail:liquidity:tvl-below-floor"]);
    expect(below.failedGates).toEqual(["liquidity"]);

    const heuristic = evaluateEarlyToken8Gates(
      passingSnapshot({ statsSource: "heuristic" }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(heuristic, "liquidity").status).toBe("fail");
    expect(gateOf(heuristic, "liquidity").reasons).toEqual(["fail:liquidity:unmeasured-stats"]);

    const gecko = evaluateEarlyToken8Gates(
      passingSnapshot({ statsSource: "geckoterminal" }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(gecko, "liquidity").status).toBe("pass");

    for (const statsSource of [undefined, null]) {
      const result = evaluateEarlyToken8Gates(passingSnapshot({ statsSource }), CUSTOM_CONFIG);
      expect(gateOf(result, "liquidity").status).toBe("unknown-fail-closed");
      expect(gateOf(result, "liquidity").reasons).toEqual(["unknown:liquidity"]);
    }
  });

  it("gate 1 liquidity: uses exact micro-USD companion when supplied", () => {
    const result = evaluateEarlyToken8Gates(
      passingSnapshot({ tvlUsd: 5_000, tvlUsdMicro: 4_999_999_999 }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(result, "liquidity").status).toBe("fail");
  });

  it("gate 2 market-cap band: inclusive both ends", () => {
    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ mcapUsd: 50_000 }), CUSTOM_CONFIG),
        "market-cap-band",
      ).status,
    ).toBe("pass");
    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ mcapUsd: 50_000_000 }), CUSTOM_CONFIG),
        "market-cap-band",
      ).status,
    ).toBe("pass");

    const tooLow = evaluateEarlyToken8Gates(passingSnapshot({ mcapUsd: 49_999 }), CUSTOM_CONFIG);
    expect(gateOf(tooLow, "market-cap-band").reasons).toEqual(["fail:market-cap-band:below-min"]);

    const tooHigh = evaluateEarlyToken8Gates(
      passingSnapshot({ mcapUsd: 50_000_001 }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(tooHigh, "market-cap-band").reasons).toEqual(["fail:market-cap-band:above-max"]);
  });

  it("gate 3 age window: inclusive both ends and rejects <0/future-age inputs", () => {
    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ ageMinutes: 10 }), CUSTOM_CONFIG),
        "age-window",
      ).status,
    ).toBe("pass");
    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ ageMinutes: 1_440 }), CUSTOM_CONFIG),
        "age-window",
      ).status,
    ).toBe("pass");

    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ ageMinutes: 9.99 }), CUSTOM_CONFIG),
        "age-window",
      ).reasons,
    ).toEqual(["fail:age-window:below-min"]);
    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ ageMinutes: 1_440.01 }), CUSTOM_CONFIG),
        "age-window",
      ).reasons,
    ).toEqual(["fail:age-window:above-max"]);
    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ ageMinutes: -1 }), CUSTOM_CONFIG),
        "age-window",
      ).status,
    ).toBe("unknown-fail-closed");
  });

  it("gate 4 holder concentration: holder floor AND top-10 cap inclusive", () => {
    expect(
      gateOf(
        evaluateEarlyToken8Gates(
          passingSnapshot({ holders: 300, top10HolderPct: 50 }),
          CUSTOM_CONFIG,
        ),
        "holder-concentration",
      ).status,
    ).toBe("pass");

    const bothFail = evaluateEarlyToken8Gates(
      passingSnapshot({ holders: 299, top10HolderPct: 50.01 }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(bothFail, "holder-concentration").reasons).toEqual([
      "fail:holder-concentration:holders-below-floor",
      "fail:holder-concentration:top10-concentration-above-cap",
    ]);

    const fractionalHolders = evaluateEarlyToken8Gates(
      passingSnapshot({ holders: 300.5 }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(fractionalHolders, "holder-concentration").status).toBe("unknown-fail-closed");
  });

  it("gate 5 authority safety: all flags required, allowMintAuthority opt-out only skips mint check", () => {
    expect(
      gateOf(evaluateEarlyToken8Gates(passingSnapshot(), CUSTOM_CONFIG), "authority-safety").status,
    ).toBe("pass");

    const allBad = evaluateEarlyToken8Gates(
      passingSnapshot({
        freezeDisabled: false,
        mintRenounced: false,
        isBlacklisted: true,
        isSus: true,
      }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(allBad, "authority-safety").reasons).toEqual([
      "fail:authority-safety:freeze-enabled",
      "fail:authority-safety:mint-authority-active",
      "fail:authority-safety:blacklisted",
      "fail:authority-safety:suspicious",
    ]);

    const allowed = evaluateEarlyToken8Gates(passingSnapshot({ mintRenounced: false }), {
      ...CUSTOM_CONFIG,
      allowMintAuthority: true,
    });
    expect(gateOf(allowed, "authority-safety").status).toBe("pass");

    const allowedUnknownMint = evaluateEarlyToken8Gates(passingSnapshot({ mintRenounced: null }), {
      ...CUSTOM_CONFIG,
      allowMintAuthority: true,
    });
    expect(gateOf(allowedUnknownMint, "authority-safety").status).toBe("pass");

    const unknownSus = evaluateEarlyToken8Gates(
      passingSnapshot({ isSus: undefined }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(unknownSus, "authority-safety").status).toBe("unknown-fail-closed");
    expect(gateOf(unknownSus, "authority-safety").reasons).toEqual(["unknown:authority-safety"]);
  });

  it("gate 6 turnover authenticity: inclusive band rejects dead and wash pools", () => {
    // tvl = 20_000 → turnover 0.5 = 10_000, 50 = 1_000_000
    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ volume24hUsd: 10_000 }), CUSTOM_CONFIG),
        "turnover-authenticity",
      ).status,
    ).toBe("pass");
    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ volume24hUsd: 1_000_000 }), CUSTOM_CONFIG),
        "turnover-authenticity",
      ).status,
    ).toBe("pass");

    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ volume24hUsd: 9_999 }), CUSTOM_CONFIG),
        "turnover-authenticity",
      ).reasons,
    ).toEqual(["fail:turnover-authenticity:below-min"]);
    expect(
      gateOf(
        evaluateEarlyToken8Gates(passingSnapshot({ volume24hUsd: 1_000_001 }), CUSTOM_CONFIG),
        "turnover-authenticity",
      ).reasons,
    ).toEqual(["fail:turnover-authenticity:above-max"]);

    const zeroTvl = evaluateEarlyToken8Gates(
      passingSnapshot({ tvlUsd: 0, volume24hUsd: 100 }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(zeroTvl, "turnover-authenticity").status).toBe("unknown-fail-closed");
  });

  it("gate 7 order-flow: ratio AND trade-count floors inclusive", () => {
    expect(
      gateOf(
        evaluateEarlyToken8Gates(
          passingSnapshot({ buySellRatio: 1, tradeCount: 100 }),
          CUSTOM_CONFIG,
        ),
        "order-flow",
      ).status,
    ).toBe("pass");

    const fail = evaluateEarlyToken8Gates(
      passingSnapshot({ buySellRatio: 0.99, tradeCount: 99 }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(fail, "order-flow").reasons).toEqual([
      "fail:order-flow:buy-sell-ratio-below-floor",
      "fail:order-flow:trade-count-below-floor",
    ]);

    const missingRatio = evaluateEarlyToken8Gates(
      passingSnapshot({ buySellRatio: null }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(missingRatio, "order-flow").status).toBe("unknown-fail-closed");
  });

  it("gate 8 overextension: 1h ceiling and 5m anti-knife floor inclusive", () => {
    expect(
      gateOf(
        evaluateEarlyToken8Gates(
          passingSnapshot({ priceChange1hPct: 25, priceChange5mPct: -10 }),
          CUSTOM_CONFIG,
        ),
        "overextension",
      ).status,
    ).toBe("pass");

    const fail = evaluateEarlyToken8Gates(
      passingSnapshot({ priceChange1hPct: 25.01, priceChange5mPct: -10.01 }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(fail, "overextension").reasons).toEqual([
      "fail:overextension:1h-above-ceiling",
      "fail:overextension:5m-below-floor",
    ]);

    const negative = evaluateEarlyToken8Gates(
      passingSnapshot({ priceChange1hPct: -12 }),
      CUSTOM_CONFIG,
    );
    expect(gateOf(negative, "overextension").status).toBe("pass");
  });
});

describe("early-token 8-gate filter — fail-closed defaults", () => {
  it("an empty snapshot fails closed on all 8 gates and never passes", () => {
    const result = evaluateEarlyToken8Gates({}, CUSTOM_CONFIG);
    expect(result.passed).toBe(false);
    expect(result.status).toBe("unknown-fail-closed");
    expect(result.unknownGates).toEqual(EARLY_TOKEN_GATE_IDS);
    expect(result.reasons).toEqual(EARLY_TOKEN_GATE_IDS.map((gate) => `unknown:${gate}`));
  });

  it("NaN, Infinity, and -Infinity required inputs each produce unknown on every gate", () => {
    const sources: Array<[string, Partial<EarlyTokenGateSnapshot>]> = [
      [
        "NaN",
        {
          tvlUsd: Number.NaN,
          mcapUsd: Number.NaN,
          ageMinutes: Number.NaN,
          holders: Number.NaN,
          top10HolderPct: Number.NaN,
          freezeDisabled: null,
          isBlacklisted: null,
          isSus: null,
          volume24hUsd: Number.NaN,
          buySellRatio: Number.NaN,
          tradeCount: null,
          priceChange1hPct: Number.NaN,
          priceChange5mPct: Number.NaN,
        },
      ],
      [
        "Infinity",
        {
          tvlUsd: Number.POSITIVE_INFINITY,
          mcapUsd: Number.POSITIVE_INFINITY,
          ageMinutes: Number.POSITIVE_INFINITY,
          holders: Number.POSITIVE_INFINITY,
          top10HolderPct: Number.POSITIVE_INFINITY,
          freezeDisabled: null,
          isBlacklisted: null,
          isSus: null,
          volume24hUsd: Number.POSITIVE_INFINITY,
          buySellRatio: Number.POSITIVE_INFINITY,
          priceChange1hPct: Number.POSITIVE_INFINITY,
          priceChange5mPct: Number.NEGATIVE_INFINITY,
        },
      ],
    ];
    for (const [label, overrides] of sources) {
      const result = evaluateEarlyToken8Gates(passingSnapshot(overrides), CUSTOM_CONFIG);
      expect(result.passed, label).toBe(false);
      expect(result.status, label).toBe("unknown-fail-closed");
      expect(result.unknownGates, label).toEqual(EARLY_TOKEN_GATE_IDS);
      for (const verdict of result.gates) {
        expect(verdict.status, `${label}:${verdict.gate}`).toBe("unknown-fail-closed");
        expect(verdict.reasons, `${label}:${verdict.gate}`).toEqual([`unknown:${verdict.gate}`]);
      }
    }
  });

  it("invalid config is separated from candidate gate failures", () => {
    const inverted = evaluateEarlyToken8Gates(passingSnapshot({ tvlUsd: 1_000 }), {
      ...CUSTOM_CONFIG,
      minMcapUsd: 60_000_000,
      maxPriceChange1hPct: -20,
      minPriceChange5mPct: -10,
    });
    const status: EarlyTokenGateAggregateStatus = inverted.status;
    expect(inverted.passed).toBe(false);
    expect(status).toBe("invalid-config");
    expect(inverted.invalidConfig).toEqual(["market-cap-band", "overextension"]);
    expect(inverted.failedGates).toEqual([]);
    expect(inverted.unknownGates).toEqual([]);
    expect(inverted.gates).toEqual([]);
    expect(inverted.reasons).toEqual([
      "invalid-config:market-cap-band",
      "invalid-config:overextension",
    ]);
  });

  it("invalid gate config lists every misconfigured gate and keeps failedGates empty", () => {
    const result = evaluateEarlyToken8Gates(passingSnapshot({ tvlUsd: 1_000 }), {
      ...CUSTOM_CONFIG,
      minTvlUsd: Number.POSITIVE_INFINITY,
      maxTop10HolderPct: 150,
      minTradeCount: 1.5,
    });
    expect(result.passed).toBe(false);
    expect(result.status).toBe("invalid-config");
    expect(result.invalidConfig).toEqual(["liquidity", "holder-concentration", "order-flow"]);
    expect(result.failedGates).toEqual([]);
    expect(result.unknownGates).toEqual([]);
    expect(result.gates).toEqual([]);
  });

  it("rejects non-safe-integer quantization bounds as invalid config", () => {
    const cases: Array<[string, Partial<EarlyTokenGateConfig>, string]> = [
      ["age-window ms", { minAgeMinutes: 1e12, maxAgeMinutes: 2e12 }, "age-window"],
      ["turnover ppm", { minTurnover: 1e10, maxTurnover: 2e10 }, "turnover-authenticity"],
      ["order-flow ratio ppm", { minBuySellRatio: 1e10 }, "order-flow"],
      ["overextension bps", { maxPriceChange1hPct: 1e14, minPriceChange5mPct: 0 }, "overextension"],
      [
        "holder count non-safe integer",
        { minHolders: Number.MAX_SAFE_INTEGER + 1 },
        "holder-concentration",
      ],
      [
        "trade count non-safe integer",
        { minTradeCount: Number.MAX_SAFE_INTEGER + 1 },
        "order-flow",
      ],
    ];
    for (const [label, overrides, expectedGate] of cases) {
      const result = evaluateEarlyToken8Gates(passingSnapshot({ tvlUsd: 1_000 }), {
        ...CUSTOM_CONFIG,
        ...overrides,
      });
      expect(result.passed, label).toBe(false);
      expect(result.status, label).toBe("invalid-config");
      expect(result.invalidConfig, label).toEqual([expectedGate]);
      expect(result.failedGates, label).toEqual([]);
    }
  });

  it("uses safe-integer validation for percent-point and boolean config bounds", () => {
    const badTop10 = evaluateEarlyToken8Gates(passingSnapshot(), {
      ...CUSTOM_CONFIG,
      maxTop10HolderPct: 100.5,
    });
    expect(badTop10.status).toBe("invalid-config");
    expect(badTop10.invalidConfig).toEqual(["holder-concentration"]);

    const badAuthorityConfig: EarlyTokenGateConfig = { ...CUSTOM_CONFIG };
    Object.defineProperty(badAuthorityConfig, "allowMintAuthority", { value: "yes" });
    const badAuthority = evaluateEarlyToken8Gates(passingSnapshot(), badAuthorityConfig);
    expect(badAuthority.status).toBe("invalid-config");
    expect(badAuthority.invalidConfig).toEqual(["authority-safety"]);
  });

  it("aggregate status is fail when any gate fails, even alongside unknowns", () => {
    const result = evaluateEarlyToken8Gates(
      passingSnapshot({ tvlUsd: 1_000, volume24hUsd: 1_000, mcapUsd: null }),
      CUSTOM_CONFIG,
    );
    expect(result.status).toBe("fail");
    expect(result.failedGates).toEqual(["liquidity"]);
    expect(result.unknownGates).toEqual(["market-cap-band"]);
    expect(result.reasons).toEqual(["fail:liquidity:tvl-below-floor", "unknown:market-cap-band"]);
  });

  it("is deterministic and does not mutate the input snapshot", () => {
    const snapshot = Object.freeze(passingSnapshot());
    const first = evaluateEarlyToken8Gates(snapshot, CUSTOM_CONFIG);
    const second = evaluateEarlyToken8Gates(snapshot, CUSTOM_CONFIG);
    expect(first).toEqual(second);
  });
});

describe("formatEarlyTokenGateSummary", () => {
  it("formats pass and failure/unknown states crisply", () => {
    const passing = formatEarlyTokenGateSummary(
      evaluateEarlyToken8Gates(passingSnapshot(), CUSTOM_CONFIG),
    );
    expect(passing).toContain("early-token 8-gate: PASS (8/8 pass)");
    expect(passing).toContain("5.authority-safety=pass");
    expect(passing).not.toContain("reasons:");

    const failing = formatEarlyTokenGateSummary(
      evaluateEarlyToken8Gates(
        passingSnapshot({ tvlUsd: 1_000, volume24hUsd: 1_000, tvlUsdMicro: undefined }),
        CUSTOM_CONFIG,
      ),
    );
    expect(failing).toContain("early-token 8-gate: FAIL (7/8 pass)");
    expect(failing).toContain("reasons: fail:liquidity:tvl-below-floor");

    const unknown = formatEarlyTokenGateSummary(evaluateEarlyToken8Gates({}, CUSTOM_CONFIG));
    expect(unknown).toContain("early-token 8-gate: UNKNOWN-FAIL-CLOSED (0/8 pass)");
    expect(unknown).toContain("reasons: unknown:liquidity");

    const invalid = formatEarlyTokenGateSummary(
      evaluateEarlyToken8Gates(passingSnapshot(), {
        ...CUSTOM_CONFIG,
        maxTop10HolderPct: 150,
      }),
    );
    expect(invalid).toContain("early-token 8-gate: INVALID-CONFIG");
    expect(invalid).toContain("holder-concentration");
  });
});

describe("public union type exports", () => {
  it("exposes status, action, reason, step-status, and detail-code unions", () => {
    const gateStatus: EarlyTokenGateStatus = "pass";
    const aggregateStatus: EarlyTokenGateAggregateStatus = "invalid-config";
    const action: WaveRidingAction = "EXIT";
    const exitReason: WaveRidingExitReason = "EXIT:max-hold";
    const stepStatus: WaveRidingStepStatus = "hold-unknown";
    const detailCode: WaveRidingDetailCode = "max-hold";
    expect([gateStatus, aggregateStatus, action, exitReason, stepStatus, detailCode]).toEqual([
      "pass",
      "invalid-config",
      "EXIT",
      "EXIT:max-hold",
      "hold-unknown",
      "max-hold",
    ]);
  });
});

function observation(overrides: Partial<WaveRidingObservation> = {}): WaveRidingObservation {
  return {
    priceUsd: 1.2,
    depositedUsd: 100,
    pnlBps: 100,
    nowMs: T0 + MIN,
    ...overrides,
  };
}

function freshState(overrides: Partial<WaveRidingState> = {}): WaveRidingState {
  return {
    peakPnlBps: 0,
    floorBps: -1_200,
    waveArmed: false,
    openedAtMs: T0,
    ...overrides,
  };
}

describe("stepWaveRidingExit — state machine invariants", () => {
  it("creates fresh state with peak 0, unarmed, and floor at the loss cap", () => {
    expect(createWaveRidingState(T0, DEFAULT_WAVE_RIDING_CONFIG)).toEqual({
      peakPnlBps: 0,
      floorBps: -1_200,
      waveArmed: false,
      openedAtMs: T0,
    });
  });

  it("createWaveRidingState throws RangeError on invalid config or openedAtMs", () => {
    const badConfigs: WaveRidingConfig[] = [
      { ...DEFAULT_WAVE_RIDING_CONFIG, hardLossCapBps: Number.NaN },
      { ...DEFAULT_WAVE_RIDING_CONFIG, hardLossCapBps: 10_001 },
      { ...DEFAULT_WAVE_RIDING_CONFIG, hardLossCapBps: 0.4 },
      { ...DEFAULT_WAVE_RIDING_CONFIG, armProfitBps: 1_500.5 },
      { ...DEFAULT_WAVE_RIDING_CONFIG, softGivebackBps: 1_000.25 },
      { ...DEFAULT_WAVE_RIDING_CONFIG, minHoldMs: Number.MAX_SAFE_INTEGER + 1 },
      { ...DEFAULT_WAVE_RIDING_CONFIG, maxHoldMs: Number.NaN },
    ];
    for (const badConfig of badConfigs) {
      expect(() => createWaveRidingState(T0, badConfig)).toThrow(RangeError);
    }
    expect(() => createWaveRidingState(T0, badConfigs[0]!)).toThrow(/invalid config/);
    expect(() => createWaveRidingState(Number.NaN, DEFAULT_WAVE_RIDING_CONFIG)).toThrow(RangeError);
    expect(() =>
      createWaveRidingState(Number.POSITIVE_INFINITY, DEFAULT_WAVE_RIDING_CONFIG),
    ).toThrow(RangeError);
  });

  it("does not ratchet floorBps on a losing tick before the wave is armed", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const losing = stepWaveRidingExit(
      freshState(),
      observation({ pnlBps: -100, nowMs: T0 + MIN }),
      config,
    );
    expect(losing.action).toBe("HOLD");
    expect(losing.status).toBe("ok");
    expect(losing.detailCode).toBe("ok");
    expect(losing.state).toEqual({
      peakPnlBps: 0,
      floorBps: -1_200,
      waveArmed: false,
      openedAtMs: T0,
    });

    const flat = stepWaveRidingExit(freshState(), observation({ pnlBps: 0 }), config);
    expect(flat.state.floorBps).toBe(-1_200);

    const profitable = stepWaveRidingExit(freshState(), observation({ pnlBps: 100 }), config);
    expect(profitable.state.peakPnlBps).toBe(100);
    expect(profitable.state.floorBps).toBe(-900); // 100 - 1000 soft, peak > 0 now ratchets
    expect(profitable.state.waveArmed).toBe(false);
  });

  it("accepts pnlBps alone without priceUsd or depositedUsd", () => {
    const result = stepWaveRidingExit(
      freshState(),
      { pnlBps: 800, nowMs: T0 + MIN },
      DEFAULT_WAVE_RIDING_CONFIG,
    );
    expect(result.action).toBe("HOLD");
    expect(result.status).toBe("ok");
    expect(result.detailCode).toBe("ok");
    expect(result.state).toEqual({
      peakPnlBps: 800,
      floorBps: -200,
      waveArmed: false,
      openedAtMs: T0,
    });
  });

  it("derives pnlBps from currentValueUsd + depositedUsd and a total rug trips hard-loss-cap", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const derived = stepWaveRidingExit(
      freshState(),
      { currentValueUsd: 130, depositedUsd: 100, nowMs: T0 + MIN },
      config,
    );
    expect(derived.action).toBe("HOLD");
    expect(derived.status).toBe("ok");
    expect(derived.state).toEqual({
      peakPnlBps: 3_000,
      floorBps: 2_500,
      waveArmed: true,
      openedAtMs: T0,
    });

    const rug = stepWaveRidingExit(
      freshState(),
      { currentValueUsd: 0, depositedUsd: 100, nowMs: T0 + MIN },
      config,
    );
    expect(rug.action).toBe("EXIT");
    expect(rug.status).toBe("ok");
    expect(rug.exitReason).toBe("EXIT:hard-loss-cap");
    expect(rug.detailCode).toBe("hard-loss-cap");
    expect(rug.reasoning).toContain("pnl -10000bps <= -1200bps hard loss cap");
  });

  it("validates observation fields only when provided and reports precise detail codes", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const missingDeposit = stepWaveRidingExit(
      freshState(),
      { currentValueUsd: 50, nowMs: T0 + MIN },
      config,
    );
    expect(missingDeposit.status).toBe("hold-unknown");
    expect(missingDeposit.detailCode).toBe("invalid-deposit");

    const badCurrentValue = stepWaveRidingExit(
      freshState(),
      { currentValueUsd: Number.NaN, depositedUsd: 100, nowMs: T0 + MIN },
      config,
    );
    expect(badCurrentValue.detailCode).toBe("invalid-pnl");

    const overflowPnl = stepWaveRidingExit(
      freshState(),
      { currentValueUsd: Number.MAX_VALUE, depositedUsd: 0.1, nowMs: T0 + MIN },
      config,
    );
    expect(overflowPnl.detailCode).toBe("invalid-pnl");

    const missingPnl = stepWaveRidingExit(freshState(), { nowMs: T0 + MIN }, config);
    expect(missingPnl.detailCode).toBe("invalid-observation");
  });

  it("assigns a distinct machine-readable detailCode to every refusal branch", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const armed = freshState({ peakPnlBps: 3_000, floorBps: 2_500, waveArmed: true });
    const cases: Array<[string, WaveRidingObservation, WaveRidingDetailCode]> = [
      ["invalid-observation", { nowMs: T0 + MIN }, "invalid-observation"],
      ["invalid-price", observation({ priceUsd: Number.NaN }), "invalid-price"],
      ["invalid-price-zero", observation({ priceUsd: 0 }), "invalid-price"],
      ["invalid-deposit", observation({ depositedUsd: 0 }), "invalid-deposit"],
      ["invalid-pnl", observation({ pnlBps: Number.NaN }), "invalid-pnl"],
      ["invalid-timestamp", observation({ nowMs: Number.NaN }), "invalid-timestamp"],
      ["time-before-open", observation({ nowMs: T0 - 1 }), "time-before-open"],
    ];
    for (const [label, obs, expected] of cases) {
      const result = stepWaveRidingExit(armed, obs, config);
      expect(result.action, label).toBe("HOLD");
      expect(result.status, label).toBe("hold-unknown");
      expect(result.detailCode, label).toBe(expected);
      expect(result.state, label).toBe(armed);
    }

    const invalidState = stepWaveRidingExit(
      freshState({ peakPnlBps: 100, floorBps: 500 }),
      observation(),
      config,
    );
    expect(invalidState.detailCode).toBe("invalid-state");

    const invalidConfig = stepWaveRidingExit(freshState(), observation(), {
      ...config,
      hardLossCapBps: 0,
    });
    expect(invalidConfig.detailCode).toBe("invalid-config");
  });

  it("advances peak monotonically, arms at threshold, and holds otherwise", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const start = freshState();
    const step1 = stepWaveRidingExit(start, observation({ pnlBps: 800 }), config);
    expect(step1.action).toBe("HOLD");
    expect(step1.status).toBe("ok");
    expect(step1.state).toEqual({
      peakPnlBps: 800,
      floorBps: -200,
      waveArmed: false,
      openedAtMs: T0,
    });

    const step2 = stepWaveRidingExit(step1.state, observation({ pnlBps: 1_500 }), config);
    expect(step2.action).toBe("HOLD");
    expect(step2.state).toEqual({
      peakPnlBps: 1_500,
      floorBps: 500,
      waveArmed: true,
      openedAtMs: T0,
    });

    const step3 = stepWaveRidingExit(step2.state, observation({ pnlBps: 1_100 }), config);
    expect(step3.action).toBe("HOLD");
    // peak stays 1500, floor stays 500 (1100 > 500)
    expect(step3.state).toEqual({
      peakPnlBps: 1_500,
      floorBps: 500,
      waveArmed: true,
      openedAtMs: T0,
    });
  });

  it("tightens the giveback after the surge threshold and never lowers floor", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const preSurge = stepWaveRidingExit(freshState(), observation({ pnlBps: 2_000 }), config);
    expect(preSurge.state.floorBps).toBe(1_000); // 2000 - 1000 soft
    expect(preSurge.state.waveArmed).toBe(true);

    const atSurge = stepWaveRidingExit(
      preSurge.state,
      observation({ pnlBps: 3_000, nowMs: T0 + 2 * MIN }),
      config,
    );
    expect(atSurge.action).toBe("HOLD");
    expect(atSurge.state.peakPnlBps).toBe(3_000);
    expect(atSurge.state.floorBps).toBe(2_500); // 3000 - 500 tight

    // Pulling back above the floor holds and does not lower the floor.
    const pullback = stepWaveRidingExit(
      atSurge.state,
      observation({ pnlBps: 2_700, nowMs: T0 + 3 * MIN }),
      config,
    );
    expect(pullback.action).toBe("HOLD");
    expect(pullback.state.floorBps).toBe(2_500);
    expect(pullback.state.peakPnlBps).toBe(3_000);
  });

  it("fires EXIT:wave-trailing-floor once armed and pnl <= ratcheted floor", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const armed = stepWaveRidingExit(freshState(), observation({ pnlBps: 1_500 }), config);
    expect(armed.state.floorBps).toBe(500);
    const exit = stepWaveRidingExit(
      armed.state,
      observation({ pnlBps: 500, nowMs: T0 + 2 * MIN }),
      config,
    );
    expect(exit.action).toBe("EXIT");
    expect(exit.exitReason).toBe("EXIT:wave-trailing-floor");
    expect(exit.detailCode).toBe("wave-trailing-floor");
    expect(exit.reasoning).toContain("EXIT:wave-trailing-floor");
    // peak/floor are still updated monotonically before the exit verdict.
    expect(exit.state.peakPnlBps).toBe(1_500);
    expect(exit.state.floorBps).toBe(500);
  });

  it("hard loss cap always wins, even after arming, exhaustion, or floor breach", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const armed = stepWaveRidingExit(freshState(), observation({ pnlBps: 3_000 }), config);
    expect(armed.state.waveArmed).toBe(true);
    const capped = stepWaveRidingExit(
      armed.state,
      observation({
        pnlBps: -1_200,
        nowMs: T0 + 10 * MIN,
        flowRatio: 0.01,
        volumeDecayBps: 9_999,
      }),
      config,
    );
    expect(capped.action).toBe("EXIT");
    expect(capped.exitReason).toBe("EXIT:hard-loss-cap");
    expect(capped.detailCode).toBe("hard-loss-cap");
  });

  it("wave exhaustion requires min hold and a flow or volume-decay breach when armed", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const armed = stepWaveRidingExit(freshState(), observation({ pnlBps: 2_000 }), config);

    // Before min hold: no exhaustion even on terrible flow.
    const tooEarly = stepWaveRidingExit(
      armed.state,
      observation({ pnlBps: 1_800, nowMs: T0 + MIN, flowRatio: 0.01 }),
      config,
    );
    expect(tooEarly.action).toBe("HOLD");

    // After min hold, flow breach fires.
    const flowExit = stepWaveRidingExit(
      armed.state,
      observation({ pnlBps: 1_800, nowMs: T0 + 5 * MIN, flowRatio: 0.2 }),
      config,
    );
    expect(flowExit.exitReason).toBe("EXIT:wave-exhaustion");
    expect(flowExit.detailCode).toBe("wave-exhaustion");
    expect(flowExit.reasoning).toContain("flow 0.20 < 0.35");
    expect(flowExit.reasoning).not.toContain("volume decay");

    // After min hold, volume decay breach fires without a flow value.
    const decayExit = stepWaveRidingExit(
      armed.state,
      observation({ pnlBps: 1_800, nowMs: T0 + 5 * MIN, volumeDecayBps: 7_000 }),
      config,
    );
    expect(decayExit.exitReason).toBe("EXIT:wave-exhaustion");
    expect(decayExit.detailCode).toBe("wave-exhaustion");
    expect(decayExit.reasoning).toContain("volume decay 7000bps >= 7000bps");
    expect(decayExit.reasoning).not.toContain("flow ");

    // Only the breached condition is named when both values are supplied.
    const flowOnlyBreach = stepWaveRidingExit(
      armed.state,
      observation({
        pnlBps: 1_800,
        nowMs: T0 + 5 * MIN,
        flowRatio: 0.2,
        volumeDecayBps: 100,
      }),
      config,
    );
    expect(flowOnlyBreach.exitReason).toBe("EXIT:wave-exhaustion");
    expect(flowOnlyBreach.reasoning).toContain("flow 0.20 < 0.35");
    expect(flowOnlyBreach.reasoning).not.toContain("volume decay");

    const decayOnlyBreach = stepWaveRidingExit(
      armed.state,
      observation({
        pnlBps: 1_800,
        nowMs: T0 + 5 * MIN,
        flowRatio: 1.0,
        volumeDecayBps: 7_000,
      }),
      config,
    );
    expect(decayOnlyBreach.exitReason).toBe("EXIT:wave-exhaustion");
    expect(decayOnlyBreach.reasoning).toContain("volume decay 7000bps >= 7000bps");
    expect(decayOnlyBreach.reasoning).not.toContain("flow ");

    // Healthy flow and volume: holds.
    const healthy = stepWaveRidingExit(
      armed.state,
      observation({ pnlBps: 1_800, nowMs: T0 + 5 * MIN, flowRatio: 1.0, volumeDecayBps: 100 }),
      config,
    );
    expect(healthy.action).toBe("HOLD");
    expect(healthy.detailCode).toBe("ok");
  });

  it("wave exhaustion can also fire while stalling underwater before arming", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const stalled = freshState({ peakPnlBps: 300 });
    const result = stepWaveRidingExit(
      stalled,
      observation({ pnlBps: -200, nowMs: T0 + 5 * MIN, flowRatio: 0.1 }),
      config,
    );
    expect(result.action).toBe("EXIT");
    expect(result.exitReason).toBe("EXIT:wave-exhaustion");
  });

  it("max-hold timeout fires last and never shadows safety exits", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const timedOut = stepWaveRidingExit(
      freshState(),
      observation({ pnlBps: 200, nowMs: T0 + 4 * 60 * MIN }),
      config,
    );
    expect(timedOut.action).toBe("EXIT");
    expect(timedOut.exitReason).toBe("EXIT:max-hold");
    expect(timedOut.detailCode).toBe("max-hold");

    const hardCapAtTimeout = stepWaveRidingExit(
      freshState(),
      observation({ pnlBps: -1_500, nowMs: T0 + 4 * 60 * MIN }),
      config,
    );
    expect(hardCapAtTimeout.exitReason).toBe("EXIT:hard-loss-cap");
    expect(hardCapAtTimeout.detailCode).toBe("hard-loss-cap");
  });

  it("invalid observations return hold-unknown without mutating peak or lowering floor", () => {
    const config = DEFAULT_WAVE_RIDING_CONFIG;
    const armed = freshState({
      peakPnlBps: 3_000,
      floorBps: 2_500,
      waveArmed: true,
    });
    const invalidObservations: Array<[WaveRidingObservation, WaveRidingDetailCode]> = [
      [observation({ priceUsd: Number.NaN }), "invalid-price"],
      [observation({ priceUsd: -1 }), "invalid-price"],
      [observation({ priceUsd: 0 }), "invalid-price"],
      [observation({ priceUsd: Number.POSITIVE_INFINITY }), "invalid-price"],
      [observation({ depositedUsd: Number.NaN }), "invalid-deposit"],
      [observation({ depositedUsd: 0 }), "invalid-deposit"],
      [observation({ depositedUsd: -100 }), "invalid-deposit"],
      [observation({ pnlBps: Number.NaN }), "invalid-pnl"],
      [observation({ pnlBps: Number.NEGATIVE_INFINITY }), "invalid-pnl"],
      [observation({ nowMs: Number.NaN }), "invalid-timestamp"],
      [observation({ nowMs: T0 - 1 }), "time-before-open"],
    ];
    for (const [obs, expectedDetailCode] of invalidObservations) {
      const result = stepWaveRidingExit(armed, obs, config);
      expect(result.action).toBe("HOLD");
      expect(result.status).toBe("hold-unknown");
      expect(result.exitReason).toBeNull();
      expect(result.detailCode).toBe(expectedDetailCode);
      expect(result.state).toBe(armed);
      expect(result.state.peakPnlBps).toBe(3_000);
      expect(result.state.floorBps).toBe(2_500);
    }
  });

  it("invalid state or config returns hold-unknown unchanged", () => {
    const corrupted = freshState({ peakPnlBps: 100, floorBps: 500 });
    const result = stepWaveRidingExit(
      corrupted,
      observation({ pnlBps: 1_000 }),
      DEFAULT_WAVE_RIDING_CONFIG,
    );
    expect(result.status).toBe("hold-unknown");
    expect(result.detailCode).toBe("invalid-state");
    expect(result.state).toBe(corrupted);

    const badConfig: WaveRidingConfig = {
      ...DEFAULT_WAVE_RIDING_CONFIG,
      softGivebackBps: 100,
      tightGivebackBps: 500,
    };
    const configResult = stepWaveRidingExit(
      freshState(),
      observation({ pnlBps: 1_000 }),
      badConfig,
    );
    expect(configResult.status).toBe("hold-unknown");
    expect(configResult.detailCode).toBe("invalid-config");
  });

  it("floorBps never decreases and peakPnlBps never decreases over arbitrary valid trajectories", async () => {
    const pnlArb = fc.integer({ min: -1_100, max: 10_000 });
    const stepsArb = fc.array(pnlArb, { minLength: 1, maxLength: 40 });
    await fc.assert(
      fc.property(stepsArb, (pnlSteps) => {
        let state = freshState();
        let previousFloor = state.floorBps;
        let previousPeak = state.peakPnlBps;
        for (const pnlBps of pnlSteps) {
          const result = stepWaveRidingExit(
            state,
            observation({ pnlBps, nowMs: T0 + MIN }),
            DEFAULT_WAVE_RIDING_CONFIG,
          );
          expect(result.status).toBe("ok");
          expect(result.state.floorBps).toBeGreaterThanOrEqual(previousFloor);
          expect(result.state.peakPnlBps).toBeGreaterThanOrEqual(previousPeak);
          // Once wave-armed, the floor never sits below -hardLossCap.
          expect(result.state.floorBps).toBeGreaterThanOrEqual(-1_200);
          previousFloor = result.state.floorBps;
          previousPeak = result.state.peakPnlBps;
          state = result.state;
        }
      }),
      { numRuns: 150 },
    );
  });
});
