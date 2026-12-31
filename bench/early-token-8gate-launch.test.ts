/**
 * Issue #554 Track 1 M0 — early-token 8-gate discovery filter wired into the
 * launch/runner ENTER lane behind the opt-in paper-only
 * `EARLY_TOKEN_8GATE_ENABLED` flag.
 *
 * Failure modes pinned before the code:
 *   - config default is OFF; env `true` parses; live (`PAPER_TRADING=false`)
 *     disarms an armed value through the paper-only guard while paper keeps it;
 *   - the key is a paper-only Tier 2 research flag in a sorted registry;
 *   - a complete passing snapshot returns `{ allowed: true }`;
 *   - any missing/unmeasured runtime input fails CLOSED (`allowed: false`,
 *     `[early-token-8gate]` + `unknown:<gate>`) — never guessed to pass;
 *   - failed liquidity/authority/overextension gates report exact failedGates;
 *   - `isBlacklisted`, `isSus` and `goPlusHardRisk` all fail authority-safety;
 *   - launch-lane behavior is untouched when the flag is false, and with the
 *     flag true a failing snapshot blocks ENTER with an audited rejected row
 *     while a complete passing snapshot still permits the ENTER.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import {
  clearConfigWarnings,
  configWarnings,
  loadConfigSnapshot,
} from "../engine/config-service.js";
import { KNOWN_CONFIG_KEYS } from "../engine/config/fields.js";
import { RESEARCH_FLAG_REGISTRY } from "../engine/config/research-registry.js";
import {
  DEFAULT_EARLY_TOKEN_GATE_CONFIG,
  EARLY_TOKEN_GATE_IDS,
  evaluateEarlyToken8Gates,
  formatEarlyTokenGateSummary,
  type EarlyTokenGateSnapshot,
} from "../engine/early-token-gates.js";
import {
  EARLY_TOKEN_8GATE_TAG,
  evaluateLaunchEarlyToken8Gate,
  type EarlyToken8GateMintAuthorityView,
} from "../engine/cycle/early-token-8gate-adapter.js";
import {
  runLaunchLaneStage,
  type LaunchEarlyToken8GateDeps,
} from "../engine/cycle/live-entry-launch-lane.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { EnterLaneContext } from "../engine/cycle/live-entry-lane-context.js";
import type { PoolMetrics, AgentDecision } from "../engine/types.js";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const MEME_MINT = "MemeEarlyToken111111111111111111111111111111";
const POOL = "PoolEarlyToken8Gate11111111111111111111111111";
const NOW = 1_800_000_000_000;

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

function snapshotLaunchInput(
  supplemental: Partial<EarlyTokenGateSnapshot> = {},
  config?: Parameters<typeof evaluateLaunchEarlyToken8Gate>[0]["config"],
) {
  return {
    pool: makePool({
      address: POOL,
      tokenX: SOL_MINT,
      tokenY: MEME_MINT,
      statsSource: "heuristic",
      tvlUsd: 0,
      volume24hUsd: 0,
    }),
    supplemental,
    ...(config !== undefined ? { config } : undefined),
  };
}
function passingAuthority(
  overrides: Partial<EarlyToken8GateMintAuthorityView> = {},
): EarlyToken8GateMintAuthorityView {
  return { mintAuthority: null, freezeAuthority: null, ...overrides };
}

describe("early-token 8-gate config surface", () => {
  beforeEach(() => {
    clearConfigWarnings();
  });

  it("defaults OFF and parses EARLY_TOKEN_8GATE_ENABLED=true", async () => {
    const dbPath = ":memory:";
    const off = await Effect.runPromise(
      loadConfigSnapshot({ PAPER_TRADING: "true", SQLITE_DB_PATH: dbPath }),
    );
    expect(off.earlyToken8GateEnabled).toBe(false);
    const on = await Effect.runPromise(
      loadConfigSnapshot({
        PAPER_TRADING: "true",
        SQLITE_DB_PATH: dbPath,
        EARLY_TOKEN_8GATE_ENABLED: "true",
      }),
    );
    expect(on.earlyToken8GateEnabled).toBe(true);
  });

  it("paper-only guard disarms the flag on live and keeps it on paper", async () => {
    clearConfigWarnings();
    const live = await Effect.runPromise(
      loadConfigSnapshot({
        PAPER_TRADING: "false",
        SQLITE_DB_PATH: ":memory:",
        EARLY_TOKEN_8GATE_ENABLED: "true",
      }),
    );
    expect(live.earlyToken8GateEnabled).toBe(false);
    expect(
      configWarnings.some(
        (warning) =>
          warning.name === "EARLY_TOKEN_8GATE_ENABLED" &&
          warning.applied.includes("[paper-only-guard]"),
      ),
    ).toBe(true);

    clearConfigWarnings();
    const paper = await Effect.runPromise(
      loadConfigSnapshot({
        PAPER_TRADING: "true",
        SQLITE_DB_PATH: ":memory:",
        EARLY_TOKEN_8GATE_ENABLED: "true",
      }),
    );
    expect(paper.earlyToken8GateEnabled).toBe(true);
    expect(configWarnings.some((warning) => warning.applied.includes("[paper-only-guard]"))).toBe(
      false,
    );
  });

  it("is a paper-only Tier 2 research flag and KNOWN_CONFIG_KEYS stays sorted", () => {
    expect(KNOWN_CONFIG_KEYS).toContain("EARLY_TOKEN_8GATE_ENABLED");
    expect([...KNOWN_CONFIG_KEYS]).toEqual([...KNOWN_CONFIG_KEYS].sort());
    const entry = RESEARCH_FLAG_REGISTRY.find((row) => row.key === "EARLY_TOKEN_8GATE_ENABLED");
    expect(entry).toBeDefined();
    expect(entry?.paperOnly).toBe(true);
    expect(entry?.group).toBe("Discovery, market scan and lanes");
  });

  it("refuses a hot-reload attempt enabling EARLY_TOKEN_8GATE_ENABLED while PAPER_TRADING=false", async () => {
    clearConfigWarnings();
    const base = await Effect.runPromise(
      loadConfigSnapshot({ PAPER_TRADING: "false", SQLITE_DB_PATH: ":memory:" }),
    );
    expect(base.earlyToken8GateEnabled).toBe(false);
    const reloaded = await Effect.runPromise(
      loadConfigSnapshot({
        PAPER_TRADING: "false",
        SQLITE_DB_PATH: ":memory:",
        EARLY_TOKEN_8GATE_ENABLED: "true",
      }),
    );
    expect(reloaded.earlyToken8GateEnabled).toBe(false);
    expect(
      configWarnings.some(
        (warning) =>
          warning.name === "EARLY_TOKEN_8GATE_ENABLED" &&
          warning.applied.includes("[paper-only-guard]"),
      ),
    ).toBe(true);
  });
});

describe("early-token 8-gate launch adapter", () => {
  it("allows only when every gate passes", () => {
    const snapshot = passingSnapshot();
    const expected = evaluateEarlyToken8Gates(snapshot);
    expect(expected.status).toBe("pass");
    expect(evaluateLaunchEarlyToken8Gate(snapshotLaunchInput(snapshot))).toEqual({ allowed: true });
  });

  it("fails closed on a missing/empty snapshot with [early-token-8gate] and unknown:<gate>", () => {
    const result = evaluateLaunchEarlyToken8Gate(snapshotLaunchInput({ statsSource: null }));
    expect(result.allowed).toBe(false);
    if (result.allowed) throw new Error("expected rejection");
    expect(result.kind).toBe("rejected");
    expect(result.status).toBe("unknown-fail-closed");
    expect(result.failedGates).toEqual([]);
    expect(result.unknownGates).toEqual(EARLY_TOKEN_GATE_IDS);
    expect(result.reason.startsWith(EARLY_TOKEN_8GATE_TAG)).toBe(true);
    expect(result.reason).toContain("unknown:liquidity");
    expect(result.reason).toContain(formatEarlyTokenGateSummary(evaluateEarlyToken8Gates({})));
  });

  it("derives honest values from runtime sources and leaves unavailable telemetry unknown", () => {
    const result = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenXFreezeAuthorityDisabled: true,
        tokenYFreezeAuthorityDisabled: true,
        tokenYMarketCapUsd: 1_000_000,
      }),
      discovered: {
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenYHolders: 2_000,
        tokenYPriceChange1hPct: 0.05,
      },
      tokenRiskSignals: new Map([
        [MEME_MINT, { isSus: false, goPlusHardRisk: null, mintAuthorityPresent: false }],
      ]),
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      stablecoinMints: new Set<string>(),
      nowMs: NOW,
    });
    expect(result.allowed).toBe(false);
    if (result.allowed) throw new Error("expected rejection");
    expect(result.status).toBe("unknown-fail-closed");
    expect(result.failedGates).toEqual([]);
    expect(result.unknownGates).toEqual(["holder-concentration", "order-flow", "overextension"]);
  });

  it("passes all 8 gates when runtime derivation is supplemented with observed telemetry", () => {
    const result = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenXFreezeAuthorityDisabled: true,
        tokenYFreezeAuthorityDisabled: true,
        tokenYMarketCapUsd: 1_000_000,
      }),
      discovered: {
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenYHolders: 2_000,
        tokenYPriceChange1hPct: 0.05,
      },
      tokenRiskSignals: new Map([
        [MEME_MINT, { isSus: false, goPlusHardRisk: null, mintAuthorityPresent: false }],
      ]),
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      stablecoinMints: new Set<string>(),
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(result.allowed).toBe(true);
  });

  it("reports exact failed gates for liquidity, authority and overextension", () => {
    const lowTvl = evaluateLaunchEarlyToken8Gate(
      snapshotLaunchInput(passingSnapshot({ tvlUsd: 4_000 })),
    );
    expect(lowTvl.allowed).toBe(false);
    if (lowTvl.allowed) throw new Error("expected rejection");
    expect(lowTvl.kind).toBe("rejected");
    expect(lowTvl.status).toBe("fail");
    expect(lowTvl.failedGates).toEqual(["liquidity"]);
    expect(lowTvl.unknownGates).toEqual([]);
    expect(lowTvl.reason.startsWith(EARLY_TOKEN_8GATE_TAG)).toBe(true);
    expect(lowTvl.reason).toContain("fail:liquidity:tvl-below-floor");

    const authority = evaluateLaunchEarlyToken8Gate(
      snapshotLaunchInput(passingSnapshot({ isBlacklisted: true })),
    );
    expect(authority.allowed).toBe(false);
    if (authority.allowed) throw new Error("expected rejection");
    expect(authority.failedGates).toEqual(["authority-safety"]);

    const overextended = evaluateLaunchEarlyToken8Gate(
      snapshotLaunchInput(passingSnapshot({ priceChange1hPct: 30 })),
    );
    expect(overextended.allowed).toBe(false);
    if (overextended.allowed) throw new Error("expected rejection");
    expect(overextended.failedGates).toEqual(["overextension"]);

    const knife = evaluateLaunchEarlyToken8Gate(
      snapshotLaunchInput(passingSnapshot({ priceChange5mPct: -20 })),
    );
    expect(knife.allowed).toBe(false);
    if (knife.allowed) throw new Error("expected rejection");
    expect(knife.failedGates).toEqual(["overextension"]);
  });

  it("separates invalid-config errors from candidate rejections", () => {
    const bad = evaluateLaunchEarlyToken8Gate(
      snapshotLaunchInput(passingSnapshot(), {
        ...DEFAULT_EARLY_TOKEN_GATE_CONFIG,
        minTvlUsd: -1,
      }),
    );
    expect(bad.allowed).toBe(false);
    if (bad.allowed) throw new Error("expected invalid-config");
    expect(bad.kind).toBe("invalid-config");
    expect(bad.status).toBe("invalid-config");
    expect(bad.reason).toContain("invalid gate config");
  });

  it("does not forward heuristic pool TVL/volume when supplemental overrides statsSource", () => {
    const result = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "heuristic",
        tvlUsd: 25_000,
        tvlUsdMicro: 25_000_000_000,
        volume24hUsd: 75_000,
      }),
      supplemental: {
        statsSource: "datapi",
        mcapUsd: 1_000_000,
        ageMinutes: 120,
        holders: 2_000,
        top10HolderPct: 30,
        freezeDisabled: true,
        mintRenounced: true,
        isBlacklisted: false,
        isSus: false,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange1hPct: 5,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(result.allowed).toBe(false);
    if (result.allowed) throw new Error("expected rejection");
    expect(result.unknownGates).toEqual(["liquidity", "turnover-authenticity"]);
  });

  it("fails authority-safety for isBlacklisted, isSus and goPlusHardRisk", () => {
    for (const overrides of [{ isBlacklisted: true }, { isSus: true }]) {
      const result = evaluateLaunchEarlyToken8Gate(snapshotLaunchInput(passingSnapshot(overrides)));
      expect(result.allowed, JSON.stringify(overrides)).toBe(false);
      if (result.allowed) throw new Error("expected rejection");
      expect(result.failedGates, JSON.stringify(overrides)).toEqual(["authority-safety"]);
    }

    const goPlus = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenYFreezeAuthorityDisabled: true,
        tokenYMarketCapUsd: 1_000_000,
      }),
      discovered: {
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenYHolders: 2_000,
        tokenYPriceChange1hPct: 0.05,
      },
      tokenRiskSignals: new Map([
        [MEME_MINT, { isSus: false, goPlusHardRisk: "honeypot", mintAuthorityPresent: false }],
      ]),
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(goPlus.allowed).toBe(false);
    if (goPlus.allowed) throw new Error("expected rejection");
    expect(goPlus.failedGates).toEqual(["authority-safety"]);
  });

  it("ignores heuristic pool tvl/volume: Gate 1 rejects unmeasured stats and Gate 6 sees null", () => {
    const result = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "heuristic",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenYFreezeAuthorityDisabled: true,
      }),
      discovered: {
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenYHolders: 2_000,
      },
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      supplemental: {
        mcapUsd: 1_000_000,
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange1hPct: 5,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(result.allowed).toBe(false);
    if (result.allowed) throw new Error("expected rejection");
    expect(result.status).toBe("fail");
    expect(result.failedGates).toEqual(["liquidity"]);
    expect(result.unknownGates).toContain("turnover-authenticity");
    expect(result.reason).toContain("fail:liquidity:unmeasured-stats");
    expect(result.reason).toContain("unknown:turnover-authenticity");
    expect(result.reason).not.toContain("fail:turnover-authenticity");
  });

  it("never split-brains supplemental.tvlUsd with pool.tvlUsdMicro", () => {
    const base = {
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi" as const,
        tvlUsd: 20_000,
        tvlUsdMicro: 100_000_000_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenYFreezeAuthorityDisabled: true,
        tokenYMarketCapUsd: 1_000_000,
      }),
      discovered: {
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenYHolders: 2_000,
        tokenYPriceChange1hPct: 0.05,
      },
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    };

    const lowOverride = evaluateLaunchEarlyToken8Gate({
      ...base,
      supplemental: { ...base.supplemental, tvlUsd: 1_000 },
    });
    expect(lowOverride.allowed).toBe(false);
    if (lowOverride.allowed) throw new Error("expected rejection");
    expect(lowOverride.failedGates).toContain("liquidity");
    expect(lowOverride.reason).toContain("fail:liquidity:tvl-below-floor");
    // Turnover is judged against the overridden $1,000 TVL (not the stale
    // micro-TVL), so Gate 6 also reports 60x turnover as above-max.
    expect(lowOverride.reason).toContain("fail:turnover-authenticity:above-max");

    const nullOverride = evaluateLaunchEarlyToken8Gate({
      ...base,
      supplemental: { ...base.supplemental, tvlUsd: null },
    });
    expect(nullOverride.allowed).toBe(false);
    if (nullOverride.allowed) throw new Error("expected rejection");
    expect(nullOverride.unknownGates).toContain("liquidity");
    expect(nullOverride.reason).toContain("unknown:liquidity");
  });

  it("does not treat Jupiter mintAuthorityPresent:false as proof of renouncement when RPC failed", () => {
    const result = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenXFreezeAuthorityDisabled: true,
        tokenYFreezeAuthorityDisabled: true,
        tokenYMarketCapUsd: 1_000_000,
      }),
      discovered: {
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenYHolders: 2_000,
        tokenYPriceChange1hPct: 0.05,
      },
      tokenRiskSignals: new Map([
        [MEME_MINT, { isSus: false, goPlusHardRisk: null, mintAuthorityPresent: false }],
      ]),
      mintAuthorities: { tokenX: passingAuthority(), tokenY: null },
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(result.allowed).toBe(false);
    if (result.allowed) throw new Error("expected rejection");
    expect(result.unknownGates).toContain("authority-safety");
    expect(result.reason).toContain("unknown:authority-safety");

    const active = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenXFreezeAuthorityDisabled: true,
        tokenYFreezeAuthorityDisabled: true,
        tokenYMarketCapUsd: 1_000_000,
      }),
      discovered: {
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenYHolders: 2_000,
        tokenYPriceChange1hPct: 0.05,
      },
      tokenRiskSignals: new Map([
        [MEME_MINT, { isSus: false, goPlusHardRisk: null, mintAuthorityPresent: true }],
      ]),
      mintAuthorities: { tokenX: passingAuthority(), tokenY: null },
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(active.allowed).toBe(false);
    if (active.allowed) throw new Error("expected rejection");
    expect(active.failedGates).toContain("authority-safety");
    expect(active.reason).toContain("fail:authority-safety:mint-authority-active");
  });

  it("handles quote-leg orientation, two non-major legs and mismatched discovered mints", () => {
    const basePool = makePool({
      address: POOL,
      statsSource: "datapi",
      tvlUsd: 20_000,
      volume24hUsd: 60_000,
    });
    const baseDatapi = makeDatapiStats({
      address: POOL,
      isBlacklisted: false,
      tokenXFreezeAuthorityDisabled: true,
      tokenYFreezeAuthorityDisabled: true,
    });

    // tokenX = memecoin / tokenY = SOL (the reversed quote-leg orientation).
    const reversedQuote = evaluateLaunchEarlyToken8Gate({
      pool: { ...basePool, tokenX: MEME_MINT, tokenY: SOL_MINT },
      datapiStats: { ...baseDatapi, tokenXMarketCapUsd: 1_000_000 },
      discovered: {
        tokenX: MEME_MINT,
        tokenY: SOL_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenXHolders: 2_000,
        tokenXPriceChange1hPct: 0.05,
      },
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      tokenRiskSignals: new Map([
        [MEME_MINT, { isSus: false, goPlusHardRisk: null, mintAuthorityPresent: false }],
      ]),
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(reversedQuote.allowed).toBe(true);

    // Two non-major legs: both legs must pass independently.
    const twoNonMajor = evaluateLaunchEarlyToken8Gate({
      pool: { ...basePool, tokenX: MEME_MINT, tokenY: "MemeSecond1111111111111111111111111111" },
      datapiStats: {
        ...baseDatapi,
        tokenXMarketCapUsd: 1_000_000,
        tokenYMarketCapUsd: 1_000_000,
      },
      discovered: {
        tokenX: MEME_MINT,
        tokenY: "MemeSecond1111111111111111111111111111",
        createdAtMs: NOW - 120 * 60_000,
        tokenXHolders: 2_000,
        tokenYHolders: 2_500,
        tokenXPriceChange1hPct: 0.05,
        tokenYPriceChange1hPct: 0.05,
      },
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      tokenRiskSignals: new Map([
        [MEME_MINT, { isSus: false, goPlusHardRisk: null, mintAuthorityPresent: false }],
        [
          "MemeSecond1111111111111111111111111111",
          { isSus: false, goPlusHardRisk: null, mintAuthorityPresent: false },
        ],
      ]),
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(twoNonMajor.allowed).toBe(true);

    // Discovered row with populated mints that match NEITHER leg: the leg's
    // discovered-derived fields are skipped (unknown), never positionally read.
    const mismatched = evaluateLaunchEarlyToken8Gate({
      pool: { ...basePool, tokenX: SOL_MINT, tokenY: MEME_MINT },
      datapiStats: baseDatapi,
      discovered: {
        tokenX: "OtherMintX11111111111111111111111111111",
        tokenY: "OtherMintY11111111111111111111111111111",
        createdAtMs: NOW - 120 * 60_000,
        tokenXHolders: 2_000,
        tokenYHolders: 2_000,
        tokenXPriceChange1hPct: 0.05,
        tokenYPriceChange1hPct: 0.05,
        tokenXMarketCapUsd: 1_000_000,
        tokenYMarketCapUsd: 1_000_000,
      },
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(mismatched.allowed).toBe(false);
    if (mismatched.allowed) throw new Error("expected rejection");
    expect(mismatched.unknownGates).toContain("holder-concentration");
    expect(mismatched.unknownGates).toContain("market-cap-band");
    expect(mismatched.unknownGates).toContain("overextension");
  });

  it("exempts an allowlisted stablecoin leg from freeze only, never from isBlacklisted", () => {
    const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    // Stablecoin allowlist: a stablecoin leg is treated as a major, so the
    // memecoin leg alone drives leg-derived fields and the stablecoin's freeze
    // status is never consulted.
    const stableFreeze = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: USDC_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenXFreezeAuthorityDisabled: false,
        tokenYFreezeAuthorityDisabled: true,
        tokenYMarketCapUsd: 1_000_000,
      }),
      discovered: {
        tokenX: USDC_MINT,
        tokenY: MEME_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenYHolders: 2_000,
        tokenYPriceChange1hPct: 0.05,
      },
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      tokenRiskSignals: new Map([
        [MEME_MINT, { isSus: false, goPlusHardRisk: null, mintAuthorityPresent: false }],
      ]),
      stablecoinMints: new Set([USDC_MINT]),
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(stableFreeze.allowed).toBe(true);

    // isBlacklisted is NEVER exempted, even for a stablecoin leg.
    const blacklisted = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: USDC_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: true,
        tokenXFreezeAuthorityDisabled: false,
        tokenYFreezeAuthorityDisabled: true,
        tokenYMarketCapUsd: 1_000_000,
      }),
      discovered: {
        tokenX: USDC_MINT,
        tokenY: MEME_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenYHolders: 2_000,
        tokenYPriceChange1hPct: 0.05,
      },
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      tokenRiskSignals: new Map([
        [MEME_MINT, { isSus: false, goPlusHardRisk: null, mintAuthorityPresent: false }],
      ]),
      stablecoinMints: new Set([USDC_MINT]),
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(blacklisted.allowed).toBe(false);
    if (blacklisted.allowed) throw new Error("expected rejection");
    expect(blacklisted.failedGates).toEqual(["authority-safety"]);
    expect(blacklisted.reason).toContain("fail:authority-safety:blacklisted");
  });

  it("fails closed for both-major pairs (SOL/USDC) with no early-token leg", () => {
    const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const result = evaluateLaunchEarlyToken8Gate({
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: USDC_MINT,
        statsSource: "datapi",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenXFreezeAuthorityDisabled: true,
        tokenYFreezeAuthorityDisabled: true,
      }),
      discovered: {
        tokenX: SOL_MINT,
        tokenY: USDC_MINT,
        createdAtMs: NOW - 120 * 60_000,
        tokenXHolders: 2_000,
        tokenYHolders: 2_000,
        tokenXPriceChange1hPct: 0.05,
        tokenYPriceChange1hPct: 0.05,
      },
      mintAuthorities: { tokenX: passingAuthority(), tokenY: passingAuthority() },
      stablecoinMints: new Set([USDC_MINT]),
      supplemental: {
        top10HolderPct: 30,
        buySellRatio: 1.5,
        tradeCount: 500,
        priceChange5mPct: 0,
      },
      nowMs: NOW,
    });
    expect(result.allowed).toBe(false);
    if (result.allowed) throw new Error("expected rejection");
    expect(result.status).toBe("unknown-fail-closed");
    expect(result.unknownGates).toContain("authority-safety");
    expect(result.unknownGates).toContain("holder-concentration");
    expect(result.unknownGates).toContain("market-cap-band");
  });
});

describe("launch-lane integration (paper)", () => {
  beforeEach(() => {
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(0);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({}, { status: 404 }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(2_100);
  });

  async function runLaunchCycle(earlyToken8GateEnabled: boolean): Promise<{
    readonly decisions: ReadonlyArray<{
      action: string;
      executed: boolean;
      reasoning: string;
      poolAddress: string;
      riskResult: { approved: boolean; reason: string };
    }>;
    readonly positionCount: number;
  }> {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({
          address: POOL,
          tokenX: SOL_MINT,
          tokenY: MEME_MINT,
          tokenXSymbol: "SOL",
          tokenYSymbol: "MEME",
          tvlUsd: 100_000,
          fees24hUsd: 5_000,
          volume24hUsd: 500_000,
        }),
      }),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(
            addr === POOL
              ? makeDatapiStats({
                  address: POOL,
                  tvlUsd: 100_000,
                  fees24hUsd: 5_000,
                  volume24hUsd: 500_000,
                  tokenXFreezeAuthorityDisabled: true,
                  tokenYFreezeAuthorityDisabled: true,
                })
              : null,
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: true,
        paperPortfolioUsd: 10_000,
        autoUpdate: false,
        scanIntervalMs: 600_000,
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
        minPoolTvlUsd: 10_000,
        marketScanEnabled: false,
        marketScanRunnerEnabled: true,
        marketScanRunnerMinFeeApr: 500,
        marketScanRunnerConfirmCycles: 1,
        feeCaptureHarvestCostUsd: 10,
        earlyToken8GateEnabled,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 3_500 });
      const db = yield* DbService;
      const audit = yield* AuditService;
      const positions = yield* db.getAllPositions();
      const decisions = yield* audit.getRecentDecisions(300);
      return {
        decisions: decisions.map((decision) => ({
          action: decision.action,
          executed: decision.executed,
          reasoning: decision.reasoning,
          poolAddress: decision.poolAddress,
          riskResult: decision.riskResult,
        })),
        positionCount: positions.length,
      };
    });
    return Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            readonly decisions: ReadonlyArray<{
              action: string;
              executed: boolean;
              reasoning: string;
              poolAddress: string;
              riskResult: { approved: boolean; reason: string };
            }>;
            readonly positionCount: number;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
  }

  it("is byte-identical when the flag is left OFF", async () => {
    const baseline = await runLaunchCycle(false);
    const enters = baseline.decisions.filter(
      (decision) =>
        decision.action === "ENTER" && decision.executed && decision.poolAddress === POOL,
    );
    expect(enters).toHaveLength(1);
    expect(enters[0]?.reasoning).toContain("Launch:");
    expect(baseline.positionCount).toBe(1);
    expect(
      baseline.decisions.some((decision) => decision.reasoning.includes(EARLY_TOKEN_8GATE_TAG)),
    ).toBe(false);
  }, 30_000);

  it("blocks a launch ENTER with an audited [early-token-8gate] row when inputs are unknown", async () => {
    const gated = await runLaunchCycle(true);
    const executedEnters = gated.decisions.filter(
      (decision) => decision.action === "ENTER" && decision.executed,
    );
    expect(executedEnters).toHaveLength(0);
    expect(gated.positionCount).toBe(0);
    const rejected = gated.decisions.find(
      (decision) =>
        decision.action === "ENTER" &&
        !decision.executed &&
        decision.reasoning.startsWith(EARLY_TOKEN_8GATE_TAG),
    );
    expect(rejected).toBeDefined();
    expect(rejected?.riskResult.approved).toBe(false);
    expect(rejected?.riskResult.reason.startsWith(EARLY_TOKEN_8GATE_TAG)).toBe(true);
    expect(rejected?.reasoning).toContain("early-token 8-gate: UNKNOWN-FAIL-CLOSED");
    expect(rejected?.reasoning).toContain("unknown:holder-concentration");
  }, 30_000);

  it("permits the launch ENTER when the complete snapshot passes all 8 gates", async () => {
    const complete = passingSnapshot();
    const deps: LaunchEarlyToken8GateDeps = {
      evaluate: () => evaluateLaunchEarlyToken8Gate(snapshotLaunchInput(complete)),
    };
    const config = defaultAppConfig({
      paperTrading: true,
      launchScanEnabled: true,
      launchExecutionEnabled: true,
      launchPositionMaxSizeUsd: 100,
      launchPositionMaxSizePct: 0,
      launchMaxOpenPositions: 3,
      maxOpenPositions: 5,
      maxPositionsPerPool: 1,
      maxEntrySizePct: 0,
      maxPerPoolAllocationPct: 0.4,
      earlyToken8GateEnabled: true,
      marketScanRunnerEnabled: false,
      jupiterTokenRiskEnabled: false,
    });
    const discoveredRows = new Map([
      [
        POOL,
        {
          pool: {
            address: POOL,
            tvlUsd: 100_000,
            volume24hUsd: 500_000,
            fees24hUsd: 5_000,
            apr: 60,
            binStep: 10,
            tokenX: SOL_MINT,
            tokenY: MEME_MINT,
            createdAtMs: NOW - 120 * 60_000,
            tokenYHolders: 2_000,
            tokenYFreezeDisabled: true,
            tokenYMarketCapUsd: 1_000_000,
            isBlacklisted: false,
          },
          feeYield1hPct: 5,
          volume1hUsd: 100_000,
          score: 1,
          notes: [],
        },
      ],
    ]);
    const recorded: AgentDecision[] = [];
    const rt = asOwner<LiveProgramRuntime>({
      config,
      trackedPositions: new Map(),
      launchRankedByAddress: discoveredRows,
      marketRankedByAddress: new Map(),
      launchScanPools: new Set([POOL]),
      audit: {
        recordDecision: (row: AgentDecision) =>
          Effect.sync(() => {
            recorded.push(row);
          }),
      },
      adapter: makeAdapter(
        {},
        {
          getMintAuthorities: () => Effect.succeed(passingAuthority()),
        },
      ),
      entrySolPriceUsd: 150,
      liveCycleSolPriceUsd: 150,
      paperCashUsd: 10_000,
      paperRentLockedUsd: 0,
      lastWalletBalanceUsd: 10_000,
      resolveEntryStrategySpec: () => Promise.resolve("spot" as const),
    });
    const rawDecisions: unknown[] = [];
    const frame = asOwner<LivePoolFrame>({
      poolAddress: POOL,
      cycleId: "cycle-early-token-pass",
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi",
        tvlUsd: 100_000,
        volume24hUsd: 500_000,
        fees24hUsd: 5_000,
        binStep: 10,
        activeBinId: 5_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenXFreezeAuthorityDisabled: true,
        tokenYFreezeAuthorityDisabled: true,
        tokenYMarketCapUsd: 1_000_000,
      }),
      metrics: asOwner<PoolMetrics>({
        provenance: "heuristic",
        volumeAuthenticity: 0,
        binUtilization: 0,
        binUtilizationKnown: false,
        netDriftBins: 0,
      }),
      recentBins: [],
      known24hPriceChangePct: null,
      netDriftBins: 0,
      volatilityStddev: 0,
      poolHasNonMajorLeg: true,
      solBidResearch: false,
      isMarketRunner: () => false,
      mintAuthorityRunnerExempt: false,
      walletBalanceUsd: 10_000,
      portfolioValueUsd: 10_000,
      openPositions: [],
      rawDecisions: asOwner<LivePoolFrame["rawDecisions"]>(rawDecisions),
    });
    const lane = asOwner<EnterLaneContext>({
      entrySizeActiveBinDepthFraction: 0,
      activeBandDepthUsd: null,
      depthCapUsd: null,
    });
    const stageResult = await Effect.runPromise(runLaunchLaneStage(rt, frame, lane, false, deps));
    expect(stageResult).toBe(true);
    expect(recorded).toHaveLength(0);
    expect(rawDecisions).toHaveLength(1);
    const entered = asOwner<{ action: string; poolAddress: string }>(rawDecisions[0]);
    expect(entered.action).toBe("ENTER");
    expect(entered.poolAddress).toBe(POOL);
  });

  it("blocks rotation EXIT and rotarm when the 8-gate filter rejects a full-portfolio challenger", async () => {
    const config = defaultAppConfig({
      paperTrading: true,
      launchScanEnabled: true,
      launchExecutionEnabled: true,
      launchPositionMaxSizeUsd: 100,
      launchPositionMaxSizePct: 0,
      launchMaxOpenPositions: 3,
      maxOpenPositions: 1,
      maxPositionsPerPool: 1,
      maxEntrySizePct: 0,
      maxPerPoolAllocationPct: 0.4,
      earlyToken8GateEnabled: true,
      marketScanRunnerEnabled: true,
      marketScanRotationEnabled: true,
      marketScanRotationAprMult: 1,
      jupiterTokenRiskEnabled: false,
    });
    const INCUMBENT_POOL = "PoolIncumbent1111111111111111111111111111";
    const incumbent = asOwner<never>({
      positionId: "incumbent-1",
      poolAddress: INCUMBENT_POOL,
      tokenX: SOL_MINT,
      tokenY: "IncumbentToken11111111111111111111111111",
      positionPubKey: "incumbent-pubkey",
      lowerBinId: 4_990,
      upperBinId: 5_010,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      highestValueUsd: 1_000,
      entryPriceUsd: 1,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      entrySolPriceUsd: 150,
      cumulativeFeesClaimedUsd: 0,
      cumulativeFeesClaimedSol: null,
      cumulativeRewardsClaimedUsd: 0,
      cumulativeRewardsClaimedSol: null,
      realizedPnlUsd: null,
      realizedPnlSol: null,
      timestamp: NOW - 10 * 60 * 60_000,
      positionMode: "normal",
      entryOverheadUsd: 2.96,
      valuationAnchorLowerBinId: 4_990,
      valuationAnchorUpperBinId: 5_010,
      valuationAnchorActiveBinId: 5_000,
      valuationAnchorPriceXUsd: 1,
      valuationAnchorPriceYUsd: 1,
    });
    const recorded: AgentDecision[] = [];
    const metadataWrites: string[] = [];
    const rawDecisions: unknown[] = [];
    const tracked = new Map([["incumbent-1", incumbent]]);
    const rt = asOwner<LiveProgramRuntime>({
      config,
      trackedPositions: tracked,
      positionRangeStatsCache: new Map(),
      binHistory: new Map(),
      launchRankedByAddress: new Map(),
      marketRankedByAddress: new Map(),
      launchScanPools: new Set([POOL]),
      audit: {
        recordDecision: (row: AgentDecision) =>
          Effect.sync(() => {
            recorded.push(row);
          }),
      },
      db: {
        setMetadata: (key: string) =>
          Effect.sync(() => {
            metadataWrites.push(key);
          }),
      },
      adapter: makeAdapter(
        {},
        {
          getMintAuthorities: () => Effect.succeed(passingAuthority()),
        },
      ),
      poolFeeAprByAddress: new Map([
        [INCUMBENT_POOL, { feeAprPct: 10, tvlUsd: 100_000, measured: true, scanCount: 5 }],
      ]),
      entrySolPriceUsd: 150,
      liveCycleSolPriceUsd: 150,
      paperCashUsd: 10_000,
      paperRentLockedUsd: 0,
      lastWalletBalanceUsd: 10_000,
      resolveEntryStrategySpec: () => Promise.resolve("spot" as const),
    });
    const frame = asOwner<LivePoolFrame>({
      poolAddress: POOL,
      cycleId: "cycle-early-token-rotation",
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "heuristic",
        tvlUsd: 100_000,
        volume24hUsd: 500_000,
        fees24hUsd: 5_000,
        binStep: 10,
        activeBinId: 5_000,
      }),
      datapiStats: makeDatapiStats({
        address: POOL,
        isBlacklisted: false,
        tokenXFreezeAuthorityDisabled: true,
        tokenYFreezeAuthorityDisabled: true,
      }),
      metrics: asOwner<PoolMetrics>({
        provenance: "heuristic",
        volumeAuthenticity: 0,
        binUtilization: 0,
        binUtilizationKnown: false,
        netDriftBins: 0,
      }),
      recentBins: [],
      known24hPriceChangePct: null,
      netDriftBins: 0,
      volatilityStddev: 0,
      poolHasNonMajorLeg: true,
      solBidResearch: false,
      isMarketRunner: () => true,
      mintAuthorityRunnerExempt: false,
      walletBalanceUsd: 10_000,
      portfolioValueUsd: 10_000,
      openPositions: [incumbent],
      poolFeeAprPct: 10_000,
      runnerAprOutlier: null,
      rawDecisions: asOwner<LivePoolFrame["rawDecisions"]>(rawDecisions),
    });
    const lane = asOwner<EnterLaneContext>({
      entrySizeActiveBinDepthFraction: 0,
      activeBandDepthUsd: null,
      depthCapUsd: null,
    });
    const stageResult = await Effect.runPromise(runLaunchLaneStage(rt, frame, lane, false));
    expect(stageResult).toBe(true);
    const rotationExits = rawDecisions.filter(
      (decision) => asOwner<{ action: string }>(decision).action === "EXIT",
    );
    expect(rotationExits).toHaveLength(0);
    expect(metadataWrites.filter((key) => key.startsWith("rotarm:"))).toHaveLength(0);
    const rejected = recorded.find((row) => row.reasoning.startsWith(EARLY_TOKEN_8GATE_TAG));
    expect(rejected).toBeDefined();
    expect(rejected?.action).toBe("ENTER");
    expect(rejected?.reasoning).toContain("early-token 8-gate");
  });

  it("fails closed on invalid-config without recording a candidate-rejection ENTER audit row", async () => {
    const deps: LaunchEarlyToken8GateDeps = {
      evaluate: () => ({
        allowed: false,
        kind: "invalid-config",
        status: "invalid-config",
        reason: `${EARLY_TOKEN_8GATE_TAG} invalid gate config — early-token 8-gate: INVALID-CONFIG`,
        failedGates: [],
        unknownGates: [],
      }),
    };
    const config = defaultAppConfig({
      paperTrading: true,
      launchScanEnabled: true,
      launchExecutionEnabled: true,
      launchPositionMaxSizeUsd: 100,
      launchPositionMaxSizePct: 0,
      launchMaxOpenPositions: 3,
      maxOpenPositions: 5,
      maxPositionsPerPool: 1,
      maxEntrySizePct: 0,
      maxPerPoolAllocationPct: 0.4,
      earlyToken8GateEnabled: true,
      marketScanRunnerEnabled: false,
      jupiterTokenRiskEnabled: false,
    });
    const recorded: AgentDecision[] = [];
    const rawDecisions: unknown[] = [];
    const rt = asOwner<LiveProgramRuntime>({
      config,
      trackedPositions: new Map(),
      positionRangeStatsCache: new Map(),
      binHistory: new Map(),
      launchRankedByAddress: new Map(),
      marketRankedByAddress: new Map(),
      launchScanPools: new Set([POOL]),
      audit: {
        recordDecision: (row: AgentDecision) =>
          Effect.sync(() => {
            recorded.push(row);
          }),
      },
      adapter: makeAdapter(
        {},
        {
          getMintAuthorities: () => Effect.succeed(passingAuthority()),
        },
      ),
      entrySolPriceUsd: 150,
      liveCycleSolPriceUsd: 150,
      paperCashUsd: 10_000,
      paperRentLockedUsd: 0,
      lastWalletBalanceUsd: 10_000,
      resolveEntryStrategySpec: () => Promise.resolve("spot" as const),
    });
    const frame = asOwner<LivePoolFrame>({
      poolAddress: POOL,
      cycleId: "cycle-early-token-invalid-config",
      pool: makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: MEME_MINT,
        statsSource: "datapi",
        tvlUsd: 20_000,
        volume24hUsd: 60_000,
        binStep: 10,
        activeBinId: 5_000,
      }),
      datapiStats: makeDatapiStats({ address: POOL }),
      metrics: asOwner<PoolMetrics>({
        provenance: "datapi",
        volumeAuthenticity: 0.9,
        binUtilization: 0.8,
        binUtilizationKnown: true,
        netDriftBins: 0,
      }),
      recentBins: [],
      known24hPriceChangePct: null,
      netDriftBins: 0,
      volatilityStddev: 0,
      poolHasNonMajorLeg: true,
      solBidResearch: false,
      isMarketRunner: () => false,
      mintAuthorityRunnerExempt: false,
      walletBalanceUsd: 10_000,
      portfolioValueUsd: 10_000,
      openPositions: [],
      rawDecisions: asOwner<LivePoolFrame["rawDecisions"]>(rawDecisions),
    });
    const lane = asOwner<EnterLaneContext>({
      entrySizeActiveBinDepthFraction: 0,
      activeBandDepthUsd: null,
      depthCapUsd: null,
    });
    const stageResult = await Effect.runPromise(runLaunchLaneStage(rt, frame, lane, false, deps));
    expect(stageResult).toBe(true);
    expect(rawDecisions).toHaveLength(0);
    expect(recorded).toHaveLength(0);
  });
});
