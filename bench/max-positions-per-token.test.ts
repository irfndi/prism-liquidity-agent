import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import {
  clearConfigWarnings,
  configDefaultFor,
  configWarnings,
  ConfigLive,
  ConfigService,
  KNOWN_CONFIG_KEYS,
} from "../engine/config-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { EURC_MINT } from "../engine/depeg-liquidity-detector.js";
import { checkPerTokenPositionCap } from "../engine/per-token-position-cap.js";
import { evaluateRisk, riskConfigFromAppConfig, type RiskConfig } from "../engine/risk-service.js";
import type { RiskContext } from "../engine/services.js";
import type { AgentDecision, Position } from "../engine/types.js";
import { defaultAppConfig } from "./helpers.js";

// Real allowlisted stable mints (the production STABLECOIN_MINTS default).
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const PYUSD_MINT = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo";
const STABLECOINS: ReadonlySet<string> = new Set([USDC_MINT, USDT_MINT, PYUSD_MINT, EURC_MINT]);

// Distinct meme/base tokens; the cap keys on these, never on the quote leg.
const TOKEN_A = "TokenAMint111111111111111111111111111111111";
const TOKEN_B = "TokenBMint111111111111111111111111111111111";
const TOKEN_C = "TokenCMint111111111111111111111111111111111";

function riskConfigFor(
  maxPositionsPerToken: number,
  stablecoinMints: ReadonlySet<string> = STABLECOINS,
): RiskConfig {
  // Projected through the production AppConfig -> RiskConfig path so the
  // config field is proven to reach the gate, not just the RiskConfig shape.
  return riskConfigFromAppConfig(defaultAppConfig({ maxPositionsPerToken, stablecoinMints }));
}

function makeOpenPosition(args: {
  id: string;
  poolAddress: string;
  tokenXMint?: string | null;
  tokenYMint?: string | null;
}): Position {
  return {
    id: args.id,
    poolAddress: args.poolAddress,
    poolName: "TOKEN/QUOTE",
    lowerBinId: 4_990,
    upperBinId: 5_010,
    liquidityShares: 0n,
    depositedUsd: 100,
    currentValueUsd: 100,
    unrealizedPnlUsd: 0,
    feesEarnedUsd: 0,
    openedAt: 1_000,
    tokenXMint: args.tokenXMint,
    tokenYMint: args.tokenYMint,
  };
}

function makeCtx(overrides: Partial<RiskContext> = {}): RiskContext {
  return {
    openPositions: [],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: "candidate-pool",
    candidateTokenMints: [TOKEN_A, SOL_MINT],
    ...overrides,
  };
}

function makeEnter(poolAddress: string, overrides: Partial<AgentDecision> = {}): AgentDecision {
  return {
    action: "ENTER",
    poolAddress,
    confidence: 0.8,
    reasoning: "test entry",
    positionSizeUsd: 100,
    ...overrides,
  };
}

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

describe("MAX_POSITIONS_PER_TOKEN config registration", () => {
  it("is a known key with an evidenced default of 0 (off)", async () => {
    expect(KNOWN_CONFIG_KEYS).toContain("MAX_POSITIONS_PER_TOKEN");
    expect(configDefaultFor("MAX_POSITIONS_PER_TOKEN")).toBe("0");
    vi.stubEnv("MAX_POSITIONS_PER_TOKEN", undefined);
    const config = await loadConfig();
    expect(config.maxPositionsPerToken).toBe(0);
  });

  it("accepts an opt-in integer and clamps out-of-band values to [0, 50]", async () => {
    vi.stubEnv("MAX_POSITIONS_PER_TOKEN", "2");
    expect((await loadConfig()).maxPositionsPerToken).toBe(2);

    vi.stubEnv("MAX_POSITIONS_PER_TOKEN", "-3");
    expect((await loadConfig()).maxPositionsPerToken).toBe(0);
    expect(configWarnings.some((w) => w.name === "MAX_POSITIONS_PER_TOKEN")).toBe(true);

    vi.stubEnv("MAX_POSITIONS_PER_TOKEN", "500");
    expect((await loadConfig()).maxPositionsPerToken).toBe(50);
  });
});

describe("checkPerTokenPositionCap (pure helper)", () => {
  it("allows immediately when the cap is 0 or non-finite", () => {
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
    ];
    for (const cap of [0, -1, Number.NaN]) {
      expect(
        checkPerTokenPositionCap({
          candidateTokenMints: [TOKEN_A, SOL_MINT],
          openPositions,
          maxPositionsPerToken: cap,
          stablecoinMints: STABLECOINS,
        }).allowed,
      ).toBe(true);
    }
  });

  it("never caps SOL or allowlisted stablecoin legs", () => {
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: SOL_MINT,
        tokenYMint: USDC_MINT,
      }),
      makeOpenPosition({
        id: "p2",
        poolAddress: "pool-2",
        tokenXMint: SOL_MINT,
        tokenYMint: USDT_MINT,
      }),
    ];
    // SOL/USDC and SOL/USDT candidates have no non-major leg at all.
    for (const candidate of [
      [SOL_MINT, USDC_MINT],
      [SOL_MINT, USDT_MINT],
      [USDC_MINT, EURC_MINT],
    ] as const) {
      expect(
        checkPerTokenPositionCap({
          candidateTokenMints: [...candidate],
          openPositions,
          maxPositionsPerToken: 1,
          stablecoinMints: STABLECOINS,
        }).allowed,
      ).toBe(true);
    }
  });

  it("counts a token on either leg and fails safe on missing mints", () => {
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
      makeOpenPosition({
        id: "p2",
        poolAddress: "pool-2",
        tokenXMint: USDC_MINT,
        tokenYMint: TOKEN_A,
      }),
      // Legacy row: leg mints never persisted — unknown, so it cannot match.
      makeOpenPosition({ id: "legacy", poolAddress: "pool-3" }),
    ];
    const verdict = checkPerTokenPositionCap({
      candidateTokenMints: [TOKEN_A, SOL_MINT],
      openPositions,
      maxPositionsPerToken: 2,
      stablecoinMints: STABLECOINS,
    });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("expected rejection");
    expect(verdict.mint).toBe(TOKEN_A);
    expect(verdict.openCount).toBe(2);

    // Missing candidate mints and missing open-position mints never crash or block.
    expect(
      checkPerTokenPositionCap({
        candidateTokenMints: [TOKEN_A, SOL_MINT],
        openPositions: [makeOpenPosition({ id: "legacy", poolAddress: "pool-3" })],
        maxPositionsPerToken: 1,
        stablecoinMints: STABLECOINS,
      }).allowed,
    ).toBe(true);
    expect(
      checkPerTokenPositionCap({
        candidateTokenMints: [null, undefined],
        openPositions: openPositions.slice(0, 2),
        maxPositionsPerToken: 1,
        stablecoinMints: STABLECOINS,
      }).allowed,
    ).toBe(true);
  });
});

describe("MAX_POSITIONS_PER_TOKEN ENTER gate", () => {
  it("default 0 (off) allows multiple pools sharing one meme token", () => {
    const result = evaluateRisk(
      riskConfigFor(0),
      makeEnter("pool-3"),
      makeCtx({
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
          makeOpenPosition({
            id: "p2",
            poolAddress: "pool-2",
            tokenXMint: TOKEN_A,
            tokenYMint: USDC_MINT,
          }),
        ],
      }),
    );
    expect(result.approved).toBe(true);
  });

  it("cap 1 blocks a second TOKEN/SOL pool (different bin step) with a [token-position-cap] audit tag", () => {
    const result = evaluateRisk(
      riskConfigFor(1),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
        ],
      }),
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toContain("[token-position-cap]");
    expect(result.reason).toContain(TOKEN_A);
    expect(result.reason).toContain("(1/1 open)");
  });

  it("cap 1 blocks TOKEN/USDC when TOKEN/SOL is already open", () => {
    const result = evaluateRisk(
      riskConfigFor(1),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        candidateTokenMints: [TOKEN_A, USDC_MINT],
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
        ],
      }),
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toContain("[token-position-cap]");
    expect(result.reason).toContain("(1/1 open)");
  });

  it("cap 2 allows the second pool of a token and blocks the third", () => {
    const accepted = evaluateRisk(
      riskConfigFor(2),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
        ],
      }),
    );
    expect(accepted.approved).toBe(true);

    const blocked = evaluateRisk(
      riskConfigFor(2),
      makeEnter("pool-3"),
      makeCtx({
        poolAddress: "pool-3",
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
          makeOpenPosition({
            id: "p2",
            poolAddress: "pool-2",
            tokenXMint: TOKEN_A,
            tokenYMint: USDC_MINT,
          }),
        ],
      }),
    );
    expect(blocked.approved).toBe(false);
    expect(blocked.reason).toContain("[token-position-cap]");
    expect(blocked.reason).toContain("(2/2 open)");
  });

  it("never counts majors: TOKEN_A/SOL + TOKEN_B/SOL + TOKEN_C/USDC all enter under cap 1", () => {
    const ctxBase = makeCtx({
      poolAddress: "pool-c",
      candidateTokenMints: [TOKEN_C, USDC_MINT],
      openPositions: [
        makeOpenPosition({
          id: "p1",
          poolAddress: "pool-a",
          tokenXMint: TOKEN_A,
          tokenYMint: SOL_MINT,
        }),
        makeOpenPosition({
          id: "p2",
          poolAddress: "pool-b",
          tokenXMint: TOKEN_B,
          tokenYMint: SOL_MINT,
        }),
      ],
    });
    const result = evaluateRisk(riskConfigFor(1), makeEnter("pool-c"), ctxBase);
    expect(result.approved).toBe(true);

    // A stablecoin quote leg (EURC configured) is equally exempt: a held
    // TOKEN_B/EURC position does not consume TOKEN_A's room.
    const eurcCtx = makeCtx({
      poolAddress: "pool-eurc",
      candidateTokenMints: [TOKEN_A, EURC_MINT],
      openPositions: [
        makeOpenPosition({
          id: "p1",
          poolAddress: "pool-b",
          tokenXMint: TOKEN_B,
          tokenYMint: EURC_MINT,
        }),
      ],
    });
    expect(evaluateRisk(riskConfigFor(1), makeEnter("pool-eurc"), eurcCtx).approved).toBe(true);
  });

  it("counts positions opened earlier in the same cycle (trackedPositions refresh)", () => {
    // The live loop refreshes frame.openPositions from trackedPositions at
    // each pool boundary, so a position opened this cycle by an earlier pool
    // is already in the array a later pool's risk evaluation reads.
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
    ];
    expect(
      evaluateRisk(
        riskConfigFor(1),
        makeEnter("pool-2"),
        makeCtx({ poolAddress: "pool-2", openPositions }),
      ).approved,
    ).toBe(false);
  });

  it("is enforced for every ENTER lane (normal, hot-window, launch, fallen-angel, legacy idle-redeploy)", () => {
    // Every lane emits an AgentDecision through the single risk.evaluate
    // funnel (engine/cycle/live-decision-risk.ts). positionMode is the only
    // lane provenance the gate sees. The idle-redeploy lane was retired
    // upstream (its retired keys stay quarantined in config/fields.ts); its
    // redeploy pass emitted STANDARD decisions, exercised by the plain shape.
    const lanes: ReadonlyArray<readonly [string, Partial<AgentDecision>]> = [
      ["normal", {}],
      ["hot-window", { positionMode: "hot-window" }],
      ["launch", { positionMode: "launch" }],
      ["fallen-angel", { positionMode: "fallen-angel" }],
      ["legacy idle-redeploy (standard ENTER shape)", {}],
    ];
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
    ];
    for (const [lane, overrides] of lanes) {
      const result = evaluateRisk(
        riskConfigFor(1),
        makeEnter("pool-2", overrides),
        makeCtx({ poolAddress: "pool-2", openPositions }),
      );
      expect(result.approved, lane).toBe(false);
      expect(result.reason, lane).toContain("[token-position-cap]");
    }
  });

  it("never blocks EXIT or REBALANCE (capital protection and position management stay free)", () => {
    const riskConfig = riskConfigFor(1);
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
      makeOpenPosition({
        id: "p2",
        poolAddress: "pool-2",
        tokenXMint: TOKEN_A,
        tokenYMint: USDC_MINT,
      }),
    ];
    const ctx = makeCtx({ poolAddress: "pool-2", openPositions });

    const exit = evaluateRisk(
      riskConfig,
      {
        action: "EXIT",
        poolAddress: "pool-2",
        positionId: "p2",
        confidence: 0.1,
        reasoning: "capital protection",
      },
      ctx,
    );
    expect(exit.approved).toBe(true);

    const rebalance = evaluateRisk(
      riskConfig,
      {
        action: "REBALANCE",
        poolAddress: "pool-1",
        positionId: "p1",
        confidence: 0.8,
        reasoning: "re-center",
        rebalanceParams: { newLowerBinId: 4_980, newUpperBinId: 5_020, slippageBps: 50 },
      },
      ctx,
    );
    expect(rebalance.approved).toBe(true);

    // A scale-in top-up spends fresh capital but is still a REBALANCE of an
    // existing position — the per-token ENTER cap must not block it.
    const scaleIn = evaluateRisk(
      riskConfig,
      {
        action: "REBALANCE",
        poolAddress: "pool-1",
        positionId: "p1",
        confidence: 0.8,
        reasoning: "runner scale-in",
        rebalanceParams: {
          newLowerBinId: 4_980,
          newUpperBinId: 5_020,
          slippageBps: 50,
          topUp: { amountXAtomic: 1n, amountYAtomic: 1n },
          topUpUsd: 10,
          launchScaleIn: true,
        },
      },
      ctx,
    );
    expect(scaleIn.approved).toBe(true);
  });

  it("allows major-pair candidates regardless of the cap", () => {
    const result = evaluateRisk(
      riskConfigFor(1),
      makeEnter("pool-major"),
      makeCtx({
        poolAddress: "pool-major",
        candidateTokenMints: [SOL_MINT, USDC_MINT],
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
        ],
      }),
    );
    expect(result.approved).toBe(true);
  });
});
