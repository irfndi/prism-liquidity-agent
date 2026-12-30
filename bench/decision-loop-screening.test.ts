import { describe, it, expect, afterEach, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { StrategyLive } from "../engine/strategy-service.js";
import { program } from "../engine/program.js";
import { DbLive } from "../engine/db-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { BlacklistLive } from "../engine/blacklist-service.js";
import {
  AdapterService,
  BlacklistService,
  AuditService,
  ScreenerService,
  RevenueConfigService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  AlertService,
  MemoryService,
  DbService,
  type AdapterApi,
  type BlacklistApi,
  type MeteoraDatapiApi,
  type MeteoraPoolStats,
  type MemoryApi,
} from "../engine/services.js";
import {
  defaultAppConfig,
  makePool,
  makeBinArray,
  makePosition,
  mockFetch,
  asOwner,
  runProgramCycle,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";
import {
  buildUniverseSafetyExclusion,
  serializeUniverseSafetyExclusion,
  UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX,
} from "../engine/universe-safety-exclusion.js";
import { clearTokenRiskCache } from "../engine/token-risk-service.js";
import { clearGoPlusCache } from "../engine/goplus-token-security.js";

// ─── Wave 2: blacklist unswallow + safety screening ──────────────────────────

const POOL = "PoolScreen11111111111111111111111111111111111";
const UNIVERSE_SAFETY_EXCLUSION_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_X = "So11111111111111111111111111111111111111112";
const TOKEN_Y = "FakeToken1111111111111111111111111111111111";
const BAD_DEPLOYER = "BadDeployer111111111111111111111111111111";

const tmpDir = path.resolve("bench/tmp-wave2-screening");
const deployerPath = path.join(tmpDir, "deployer-blacklist.json");
const tokenPath = path.join(tmpDir, "token-blacklist.json");

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeBlacklistFiles(deployers: ReadonlyArray<string>, tokens: ReadonlyArray<string>) {
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(deployerPath, stringifySafe(deployers));
  fs.writeFileSync(tokenPath, stringifySafe(tokens));
}

type MintAuthorities = { mintAuthority: string | null; freezeAuthority: string | null };

function makeAdapter(hooks: {
  getMintAuthorities?: (mint: string) => Effect.Effect<MintAuthorities, unknown>;
  getBinArray?: () => Effect.Effect<ReturnType<typeof makeBinArray>, unknown>;
  getPoolState?: () => Effect.Effect<ReturnType<typeof makePool>, unknown>;
}): AdapterApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    hasWallet: () => false,
    getWalletAddress: () => null,
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getWalletHoldings: () =>
      Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
    getNativeSolBalance: () => Effect.succeed(0n),
    getPoolState: hooks.getPoolState ?? (() => Effect.succeed(makePool({ address: POOL }))),
    getBinArray: hooks.getBinArray ?? (() => Effect.succeed(makeBinArray())),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () =>
      Effect.succeed({
        estimatedFeesUsd: 0,
        estimatedCostUsd: 0,
        netBenefitUsd: 0,
        source: "pool-heuristic" as const,
      }),
    enterPosition: (
      _poolAddress: string,
      _lowerBinId: number,
      _upperBinId: number,
      positionSizeUsd: number,
    ) =>
      Effect.succeed({
        positionPubKey: "mock-pos",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: positionSizeUsd / 2,
        amountYUsd: positionSizeUsd / 2,
        entryOverheadUsd: 0,
      }),
    exitPosition: () => Effect.succeed({ txSignature: "mock-tx" }),
    rebalancePosition: () =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    claimFees: () =>
      Effect.succeed({
        txSignature: "mock-tx",
        feeX: 0,
        feeY: 0,
        platformFeeX: 0,
        platformFeeY: 0,
        netFeeX: 0,
        netFeeY: 0,
      }),
    claimRewards: () =>
      Effect.succeed({
        skipped: true,
        skipReason: "no pending rewards",
        txSignatures: [],
        rewards: [],
      }),
    discoverPools: () => Effect.succeed([]),
    reportFeeCollection: () => Effect.void,
    swapUSDCForSOL: () => Effect.void,
    getTokenBalance: () => Effect.succeed(0n),
    getTokenPrices: () => Effect.succeed({}),
    getTokenDecimals: () => Effect.succeed(9),
    quoteSwapUSDCForToken: () => Effect.succeed({}),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    getMintAuthorities:
      hooks.getMintAuthorities ??
      (() => Effect.succeed({ mintAuthority: null, freezeAuthority: null })),
  } as AdapterApi;
}

function makeDatapiStats(overrides: Partial<MeteoraPoolStats> = {}): MeteoraPoolStats {
  return {
    address: POOL,
    name: "TEST",
    tvlUsd: 200_000,
    volume24hUsd: 200_000,
    fees24hUsd: 2_000,
    apr: 20,
    apy: 20,
    currentPrice: 150,
    feeTvlRatio24h: null,
    feeTvlRatio12h: null,
    feeTvlRatio4h: null,
    feeTvlRatio2h: null,
    feeTvlRatio1h: null,
    feeTvlRatio30m: null,
    dynamicFeePct: null,
    baseFeePct: null,
    hasFarm: null,
    farmApr: null,
    farmApy: null,
    isBlacklisted: false,
    tokenXFreezeAuthorityDisabled: null,
    tokenYFreezeAuthorityDisabled: null,
    tokenXVerified: null,
    tokenYVerified: null,
    tokenXSymbol: null,
    tokenYSymbol: null,
    ...overrides,
    tokenXMint: overrides.tokenXMint ?? null,
    tokenYMint: overrides.tokenYMint ?? null,
    tokenXDecimals: overrides.tokenXDecimals ?? null,
    tokenYDecimals: overrides.tokenYDecimals ?? null,
    tokenXPriceUsd: overrides.tokenXPriceUsd ?? null,
    tokenYPriceUsd: overrides.tokenYPriceUsd ?? null,
  };
}

interface RecordedMemory {
  category: string;
  content: string;
  poolAddress?: string | undefined;
}

function makeRecordingMemory(record: RecordedMemory[]): MemoryApi {
  return {
    initialize: () => Effect.void,
    upsert: (entry) =>
      Effect.sync(() => {
        record.push({
          category: entry.category,
          content: entry.content,
          poolAddress: entry.poolAddress,
        });
      }),
    getRelevantContext: () => Effect.succeed([]),
    pruneExpired: () => Effect.succeed(0),
    recordOutcome: () => Effect.void,
  };
}

function makeTestLayer(opts: {
  adapter: AdapterApi;
  blacklist: BlacklistApi;
  datapi?: MeteoraDatapiApi;
  memoryRecorded?: RecordedMemory[];
  configOverrides?: Partial<AppConfig>;
}) {
  const config = defaultAppConfig({
    watchlistPools: [POOL],
    scanIntervalMs: 3_600_000,
    paperTrading: true,
    agentHttpPort: 0,
    ...opts.configOverrides,
  });
  const dbLayer = DbLive(":memory:");
  return Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, opts.adapter),
    StrategyLive,
    opts.memoryRecorded
      ? Layer.succeed(MemoryService, makeRecordingMemory(opts.memoryRecorded))
      : Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      stopLossPct: 0.15,
      maxPerPoolAllocationPct: 0.4,
      maxPositionsPerPool: 2,
    }),
    Layer.succeed(BlacklistService, opts.blacklist),
    Layer.provide(AuditLive, dbLayer),
    Layer.succeed(ScreenerService, { screenPools: () => Effect.succeed([]) }),
    dbLayer,
    Layer.succeed(RevenueConfigService, {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
    }),
    AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(EntryPrepService, { prepareEntryTokens: () => Effect.succeed(undefined) }),
    Layer.succeed(MeteoraDatapiService, opts.datapi ?? { getPoolData: () => Effect.succeed(null) }),
    Layer.succeed(GeckoTerminalService, { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

async function runOneCycle(layer: ReturnType<typeof makeTestLayer>) {
  const test = Effect.gen(function* () {
    // program loops forever on the scheduler; race it against a timer so the
    // first (immediate) scan cycle runs and then we interrupt it.
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(50);
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        ReadonlyArray<{
          poolAddress: string;
          action: string;
          reasoning: string;
          riskResult: { approved: boolean; reason: string };
        }>,
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
}

describe("safety screening + blacklist enforcement (Wave 2)", () => {
  it("rejects exotic quote legs with an audited [quote-allowlist] decision", async () => {
    writeBlacklistFiles([], []);
    const HYPE_MINT = "HypeMint11111111111111111111111111111111111";
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getPoolState: () =>
          Effect.succeed(makePool({ address: POOL, tokenY: HYPE_MINT, tokenYSymbol: "HYPE" })),
      }),
      blacklist: Effect.runSync(
        Effect.provide(
          Effect.gen(function* () {
            return yield* BlacklistService;
          }),
          BlacklistLive({ deployerBlacklistPath: deployerPath, tokenBlacklistPath: tokenPath }),
        ),
      ),
      configOverrides: { allowedQuoteMints: new Set([TOKEN_X]) },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning).toContain("[quote-allowlist]");
  }, 15_000);

  it("rejects a pool whose token mint is blacklisted (fail-closed, recorded)", async () => {
    writeBlacklistFiles([], [TOKEN_Y]);
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      blacklist: Effect.runSync(
        Effect.provide(
          Effect.gen(function* () {
            return yield* BlacklistService;
          }),
          BlacklistLive({ deployerBlacklistPath: deployerPath, tokenBlacklistPath: tokenPath }),
        ),
      ),
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool,
      `expected exactly one recorded (rejected) decision, got: ${stringifySafe(forPool)}`,
    ).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning.toLowerCase()).toContain("blacklist");
  }, 15_000);

  it("rejects a pool whose token deployer (on-chain mint authority) is blacklisted", async () => {
    writeBlacklistFiles([BAD_DEPLOYER], []);
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getMintAuthorities: (mint: string) =>
          Effect.succeed({
            mintAuthority: mint === TOKEN_X ? BAD_DEPLOYER : null,
            freezeAuthority: null,
          }),
      }),
      blacklist: Effect.runSync(
        Effect.provide(
          Effect.gen(function* () {
            return yield* BlacklistService;
          }),
          BlacklistLive({ deployerBlacklistPath: deployerPath, tokenBlacklistPath: tokenPath }),
        ),
      ),
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool,
      `expected exactly one recorded (rejected) decision, got: ${stringifySafe(forPool)}`,
    ).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning.toLowerCase()).toContain("deployer");
  }, 15_000);

  it("fails open when the blacklist service throws a non-BlacklistError (transport error)", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () => Effect.fail(new Error("disk on fire")),
      },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool.length,
      "pool should still be processed when the blacklist transport fails",
    ).toBeGreaterThan(0);
    expect(
      forPool.every((d) => d.riskResult.approved || d.reasoning.includes("[candidate-gate]")),
      `expected no risk/screening rejections (only the downstream [candidate-gate] may reject on this heuristic fixture), got: ${stringifySafe(forPool.map((d) => d.riskResult))}`,
    ).toBe(true);
  }, 15_000);

  it("rejects a pool the Meteora Data API flags as is_blacklisted", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () => Effect.void,
      },
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ isBlacklisted: true })) },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool,
      `expected exactly one recorded (rejected) decision, got: ${stringifySafe(forPool)}`,
    ).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning.toLowerCase()).toContain("blacklist");
  }, 15_000);

  it("fails closed when the Data API blacklist flag is missing or malformed", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () => Effect.void,
      },
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ isBlacklisted: null })) },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning).toContain("Data API blacklist flag");
  }, 15_000);

  it("accepts an explicit false Data API blacklist flag", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () => Effect.void,
      },
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ isBlacklisted: false })) },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool.length).toBeGreaterThan(0);
    expect(forPool.some((decision) => decision.reasoning.includes("Data API blacklist"))).toBe(
      false,
    );
  }, 15_000);

  it("keeps protective exits running for held positions after safety rejection", async () => {
    writeBlacklistFiles([], [TOKEN_Y]);
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      blacklist: Effect.runSync(
        Effect.provide(
          Effect.gen(function* () {
            return yield* BlacklistService;
          }),
          BlacklistLive({ deployerBlacklistPath: deployerPath, tokenBlacklistPath: tokenPath }),
        ),
      ),
      configOverrides: { trailingStopConfirmCycles: 1 },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          highestValueUsd: 2_000,
          entryPriceUsd: 150,
          entryAmountXUsd: 500,
          entryAmountYUsd: 500,
          timestamp: Date.now() - 86_400_000,
        }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{
            action: string;
            reasoning: string;
            executed: boolean;
          }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(decisions.some((d) => d.reasoning.includes("[safety]"))).toBe(true);
    expect(decisions.filter((d) => d.action === "EXIT" && d.executed)).toHaveLength(1);
  }, 15_000);

  it("skips the bins RPC for a safety-rejected pool with no held positions", async () => {
    writeBlacklistFiles([], [TOKEN_Y]);
    let binArrayCalls = 0;
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getBinArray: () =>
          Effect.sync(() => {
            binArrayCalls += 1;
            return makeBinArray();
          }),
      }),
      blacklist: Effect.runSync(
        Effect.provide(
          Effect.gen(function* () {
            return yield* BlacklistService;
          }),
          BlacklistLive({ deployerBlacklistPath: deployerPath, tokenBlacklistPath: tokenPath }),
        ),
      ),
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool,
      `expected exactly one recorded (rejected) decision, got: ${stringifySafe(forPool)}`,
    ).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(binArrayCalls, "rejected positionless pool must not fetch bins").toBe(0);
  }, 15_000);

  it("still fetches bins for a safety-rejected pool with a held position", async () => {
    writeBlacklistFiles([], [TOKEN_Y]);
    let binArrayCalls = 0;
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getBinArray: () =>
          Effect.sync(() => {
            binArrayCalls += 1;
            return makeBinArray();
          }),
      }),
      blacklist: Effect.runSync(
        Effect.provide(
          Effect.gen(function* () {
            return yield* BlacklistService;
          }),
          BlacklistLive({ deployerBlacklistPath: deployerPath, tokenBlacklistPath: tokenPath }),
        ),
      ),
      configOverrides: { trailingStopConfirmCycles: 1 },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          highestValueUsd: 2_000,
          entryPriceUsd: 150,
          entryAmountXUsd: 500,
          entryAmountYUsd: 500,
          timestamp: Date.now() - 86_400_000,
        }),
      );
      yield* runProgramCycle(program);
      return binArrayCalls;
    });
    const calls = await Effect.runPromise(
      asOwner<Effect.Effect<number, Error, never>>(Effect.provide(test, layer)),
    );
    expect(calls, "held-position pool needs bins for protective exits").toBeGreaterThan(0);
  }, 15_000);

  it("rejects a pool whose token has freeze authority enabled per the Data API", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () => Effect.void,
      },
      datapi: {
        getPoolData: () =>
          Effect.succeed(makeDatapiStats({ tokenXFreezeAuthorityDisabled: false })),
      },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool,
      `expected exactly one recorded (rejected) decision, got: ${stringifySafe(forPool)}`,
    ).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning.toLowerCase()).toContain("freeze authority");
  }, 15_000);

  it("rejects a pool whose token has an on-chain freeze authority set", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getMintAuthorities: (mint: string) =>
          Effect.succeed({
            mintAuthority: null,
            freezeAuthority: mint === TOKEN_Y ? "FreezeAuth1111111111111111111111111" : null,
          }),
      }),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () => Effect.void,
      },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool,
      `expected exactly one recorded (rejected) decision, got: ${stringifySafe(forPool)}`,
    ).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning.toLowerCase()).toContain("freeze authority");
  }, 15_000);

  it("fails open in paper when the mint-authority RPC lookup fails (metadata unavailable)", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getMintAuthorities: () => Effect.fail(new Error("RPC unreachable")),
      }),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () => Effect.void,
      },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool.length,
      "pool should still be processed when metadata is unavailable",
    ).toBeGreaterThan(0);
    expect(
      forPool.every((d) => d.riskResult.approved || d.reasoning.includes("[candidate-gate]")),
      `expected no screening rejections (only the downstream [candidate-gate] may reject on this heuristic fixture), got: ${stringifySafe(forPool.map((d) => d.riskResult))}`,
    ).toBe(true);
  }, 15_000);

  it("fails CLOSED on live ENTER when mint safety RPC/decode fails (Token-2022 safety)", async () => {
    const layer = makeTestLayer({
      configOverrides: { paperTrading: false },
      adapter: makeAdapter({
        getMintAuthorities: () => Effect.fail(new Error("Token-2022 mint decode failed")),
      }),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () => Effect.void,
      },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool.length).toBeGreaterThan(0);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning).toContain("[token2022-screen]");
    expect(forPool[0]!.reasoning.toLowerCase()).toContain("fail-closed on live");
  }, 15_000);

  it("hard-rejects a Token-2022 dangerous extension leg on paper ENTER as well", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getMintAuthorities: (mint: string) =>
          Effect.succeed(
            mint === TOKEN_Y
              ? {
                  mintAuthority: null,
                  freezeAuthority: null,
                  tokenProgram: "token-2022" as const,
                  token2022Safe: false,
                  token2022RejectReasons: [
                    "permanent delegate extension present (PermanentDelegate)",
                  ],
                  token2022Extensions: ["PermanentDelegate"],
                }
              : {
                  mintAuthority: null,
                  freezeAuthority: null,
                  tokenProgram: "token" as const,
                  token2022Safe: true,
                  token2022RejectReasons: [],
                  token2022Extensions: [],
                },
          ),
      }),
      blacklist: {
        isDeployerBlacklisted: () => false,
        isTokenBlacklisted: () => false,
        checkPool: () => Effect.void,
      },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool.length).toBeGreaterThan(0);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning).toContain("[token2022-screen]");
    expect(forPool[0]!.reasoning.toLowerCase()).toContain("permanent delegate");
  }, 15_000);
});

describe("BR20 gate-before-RPC fast reject", () => {
  const permissiveBlacklist: BlacklistApi = {
    isDeployerBlacklisted: () => false,
    isTokenBlacklisted: () => false,
    checkPool: () => Effect.void,
  };

  function countedAdapter(counters: { poolStateCalls: number; binArrayCalls: number }): AdapterApi {
    return makeAdapter({
      getPoolState: () =>
        Effect.sync(() => {
          counters.poolStateCalls += 1;
          return makePool({ address: POOL });
        }),
      getBinArray: () =>
        Effect.sync(() => {
          counters.binArrayCalls += 1;
          return makeBinArray();
        }),
    });
  }

  it("rejects a Data-API-blacklisted positionless pool with zero pool-state or bin RPCs", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0 };
    const layer = makeTestLayer({
      adapter: countedAdapter(counters),
      blacklist: permissiveBlacklist,
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ isBlacklisted: true })) },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning).toContain("Meteora Data API flags pool as blacklisted");
    expect(counters.poolStateCalls).toBe(0);
    expect(counters.binArrayCalls).toBe(0);
  }, 15_000);

  it("rejects a positionless pool strictly below the lowest enabled lane TVL floor before any RPC", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0 };
    const layer = makeTestLayer({
      adapter: countedAdapter(counters),
      blacklist: permissiveBlacklist,
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({ tvlUsd: 10_000, volume24hUsd: 10_000, fees24hUsd: 100 }),
          ),
      },
      configOverrides: {
        minPoolTvlUsd: 50_000,
        launchScanEnabled: false,
        launchExecutionEnabled: false,
        fallenAngelEnabled: false,
        hotWindowEnabled: false,
      },
    });

    const decisions = await runOneCycle(layer);
    expect(decisions.filter((d) => d.poolAddress === POOL)).toHaveLength(0);
    expect(counters.poolStateCalls).toBe(0);
    expect(counters.binArrayCalls).toBe(0);
  }, 15_000);

  it("does not fast-reject at the TVL floor boundary (strictly below only)", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0 };
    const layer = makeTestLayer({
      adapter: countedAdapter(counters),
      blacklist: permissiveBlacklist,
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({ tvlUsd: 50_000, volume24hUsd: 10_000, fees24hUsd: 100 }),
          ),
      },
      configOverrides: {
        minPoolTvlUsd: 50_000,
        launchScanEnabled: false,
        launchExecutionEnabled: false,
        fallenAngelEnabled: false,
        hotWindowEnabled: false,
      },
    });

    await runOneCycle(layer);
    expect(counters.poolStateCalls).toBe(1);
  }, 15_000);

  it("never fast-rejects a held position even when Data API TVL is below the floor", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0 };
    const layer = makeTestLayer({
      adapter: countedAdapter(counters),
      blacklist: permissiveBlacklist,
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({ tvlUsd: 10_000, volume24hUsd: 10_000, fees24hUsd: 100 }),
          ),
      },
      configOverrides: {
        minPoolTvlUsd: 50_000,
        launchScanEnabled: false,
        launchExecutionEnabled: false,
        fallenAngelEnabled: false,
        hotWindowEnabled: false,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(makePosition({ poolAddress: POOL, positionPubKey: "held-pos" }));
      yield* runProgramCycle(program);
      return {
        poolStateCalls: counters.poolStateCalls,
        binArrayCalls: counters.binArrayCalls,
      };
    });
    const result = await Effect.runPromise(
      asOwner<Effect.Effect<{ poolStateCalls: number; binArrayCalls: number }, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
    expect(result.poolStateCalls).toBe(1);
    expect(result.binArrayCalls).toBe(1);
  }, 15_000);

  it("includes an enabled hot-window lane's lower floor when deciding the TVL fast reject", async () => {
    const atHotFloor = { poolStateCalls: 0, binArrayCalls: 0 };
    const layerAtFloor = makeTestLayer({
      adapter: countedAdapter(atHotFloor),
      blacklist: permissiveBlacklist,
      datapi: {
        getPoolData: () =>
          Effect.succeed(makeDatapiStats({ tvlUsd: 3_000, volume24hUsd: 10_000, fees24hUsd: 100 })),
      },
      configOverrides: {
        minPoolTvlUsd: 50_000,
        launchScanEnabled: false,
        launchExecutionEnabled: false,
        fallenAngelEnabled: false,
        hotWindowEnabled: true,
        hotWindowMinPoolTvlUsd: 2_000,
      },
    });
    await runOneCycle(layerAtFloor);
    expect(atHotFloor.poolStateCalls).toBe(1);

    const belowHotFloor = { poolStateCalls: 0, binArrayCalls: 0 };
    const layerBelowFloor = makeTestLayer({
      adapter: countedAdapter(belowHotFloor),
      blacklist: permissiveBlacklist,
      datapi: {
        getPoolData: () =>
          Effect.succeed(makeDatapiStats({ tvlUsd: 1_500, volume24hUsd: 10_000, fees24hUsd: 100 })),
      },
      configOverrides: {
        minPoolTvlUsd: 50_000,
        launchScanEnabled: false,
        launchExecutionEnabled: false,
        fallenAngelEnabled: false,
        hotWindowEnabled: true,
        hotWindowMinPoolTvlUsd: 2_000,
      },
    });
    await runOneCycle(layerBelowFloor);
    expect(belowHotFloor.poolStateCalls).toBe(0);
  }, 15_000);

  it("persists a universe safety exclusion and stops all pool RPC + audit on later cycles (#591)", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0, mintCalls: 0 };
    const baseAdapter = countedAdapter(counters);
    const layer = makeTestLayer({
      adapter: {
        ...baseAdapter,
        getMintAuthorities: (mint: string) =>
          Effect.sync(() => {
            counters.mintCalls += 1;
            return mint === TOKEN_Y
              ? {
                  mintAuthority: null,
                  freezeAuthority: null,
                  transferFeeEnabled: false,
                  tokenProgram: "token-2022" as const,
                  token2022Safe: false,
                  token2022RejectReasons: [
                    "permanent delegate extension present (PermanentDelegate)",
                  ],
                  token2022Extensions: ["PermanentDelegate"],
                }
              : {
                  mintAuthority: null,
                  freezeAuthority: null,
                  transferFeeEnabled: false,
                  tokenProgram: "token" as const,
                  token2022Safe: true,
                  token2022RejectReasons: [],
                  token2022Extensions: [],
                };
          }),
      },
      blacklist: permissiveBlacklist,
      configOverrides: { scanIntervalMs: 50 },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 5_000 });
      const audit = yield* AuditService;
      const db = yield* DbService;
      return {
        decisions: yield* audit.getRecentDecisions(50),
        exclusionRaw: yield* db.getMetadata(`${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${POOL}`),
      };
    });
    const { decisions, exclusionRaw } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<{
              poolAddress: string;
              reasoning: string;
              riskResult: { approved: boolean };
            }>;
            exclusionRaw: string | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    // #591 supersedes the BR20 repeat-audit expectation: cycle 1 audits the
    // deterministic rejection once and persists the exclusion; cycle 2 never
    // scans the pool at all (no decision, no RPC of any kind).
    expect(forPool).toHaveLength(1);
    expect(forPool[0]!.reasoning).toContain("[token2022-screen]");
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(counters.poolStateCalls).toBe(1);
    expect(counters.binArrayCalls).toBe(0);
    // Exactly one screen (2 legs) on cycle 1; cycle 2 was excluded before
    // the mint screen, Data API fast path, and getPoolState.
    expect(counters.mintCalls).toBe(2);
    expect(exclusionRaw).not.toBeNull();
    // SAFETY: the persisted exclusion is JSON written by serializeUniverseSafetyExclusion.
    const persisted = JSON.parse(exclusionRaw!) as {
      kind: string;
      reason: string;
      tokenX: string;
      tokenY: string;
      recordedAtMs: number;
      expiresAtMs: number;
    };
    expect(persisted!.kind).toBe("token2022");
    expect(persisted!.reason).toContain("permanent delegate");
    expect(persisted!.tokenX).toBe(TOKEN_X);
    expect(persisted!.tokenY).toBe(TOKEN_Y);
    expect(persisted!.expiresAtMs).toBeGreaterThan(persisted!.recordedAtMs);
    expect(persisted!.expiresAtMs).toBeLessThanOrEqual(
      persisted!.recordedAtMs + UNIVERSE_SAFETY_EXCLUSION_TTL_MS,
    );
  }, 20_000);

  it("never uses the cached-rejection fast path while the pool holds a position", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0 };
    const baseAdapter = countedAdapter(counters);
    const layer = makeTestLayer({
      adapter: {
        ...baseAdapter,
        getMintAuthorities: () =>
          Effect.succeed({
            mintAuthority: null,
            freezeAuthority: null,
            transferFeeEnabled: false,
            tokenProgram: "token-2022" as const,
            token2022Safe: false,
            token2022RejectReasons: ["permanent delegate extension present (PermanentDelegate)"],
            token2022Extensions: ["PermanentDelegate"],
          }),
      },
      blacklist: permissiveBlacklist,
      configOverrides: { scanIntervalMs: 50 },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(makePosition({ poolAddress: POOL, positionPubKey: "held-pos" }));
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 5_000 });
      return {
        poolStateCalls: counters.poolStateCalls,
        // #591: a held pool is never recorded as excluded — its protective
        // exits must keep evaluating on the full path every cycle.
        exclusionRaw: yield* db.getMetadata(`${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${POOL}`),
      };
    });
    const { poolStateCalls, exclusionRaw } = await Effect.runPromise(
      asOwner<Effect.Effect<{ poolStateCalls: number; exclusionRaw: string | null }, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
    expect(poolStateCalls).toBeGreaterThanOrEqual(2);
    expect(exclusionRaw).toBeNull();
  }, 20_000);

  it("re-screens an expired exclusion in full and records a fresh TTL (#591)", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0, mintCalls: 0 };
    const baseAdapter = countedAdapter(counters);
    const layer = makeTestLayer({
      adapter: {
        ...baseAdapter,
        getMintAuthorities: (mint: string) =>
          Effect.sync(() => {
            counters.mintCalls += 1;
            return mint === TOKEN_Y
              ? {
                  mintAuthority: null,
                  freezeAuthority: null,
                  transferFeeEnabled: false,
                  tokenProgram: "token-2022" as const,
                  token2022Safe: false,
                  token2022RejectReasons: [
                    "permanent delegate extension present (PermanentDelegate)",
                  ],
                  token2022Extensions: ["PermanentDelegate"],
                }
              : {
                  mintAuthority: null,
                  freezeAuthority: null,
                  transferFeeEnabled: false,
                  tokenProgram: "token" as const,
                  token2022Safe: true,
                  token2022RejectReasons: [],
                  token2022Extensions: [],
                };
          }),
      },
      blacklist: permissiveBlacklist,
    });
    const expiredEntry = buildUniverseSafetyExclusion({
      poolAddress: POOL,
      tokenX: TOKEN_X,
      tokenY: TOKEN_Y,
      kind: "token2022",
      reason: "[token2022-screen] stale",
      allowTransferFeeTokens: false,
      nowMs: Date.now() - UNIVERSE_SAFETY_EXCLUSION_TTL_MS - 1_000,
    });
    expect(expiredEntry).not.toBeNull();
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.setMetadata(
        `${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${POOL}`,
        serializeUniverseSafetyExclusion(expiredEntry!),
      );
      yield* runProgramCycle(program, { cycles: 1, fallbackMs: 5_000 });
      const audit = yield* AuditService;
      return {
        decisions: yield* audit.getRecentDecisions(50),
        exclusionRaw: yield* db.getMetadata(`${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${POOL}`),
      };
    });
    const { decisions, exclusionRaw } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<{
              poolAddress: string;
              reasoning: string;
              riskResult: { approved: boolean };
            }>;
            exclusionRaw: string | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    // Expiry forces the full screen again: pool state + both mint reads run,
    // the rejection is audited, and a fresh bounded TTL is persisted.
    expect(counters.poolStateCalls).toBe(1);
    expect(counters.mintCalls).toBe(2);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool.length).toBeGreaterThan(0);
    expect(forPool[0]!.reasoning).toContain("[token2022-screen]");
    expect(exclusionRaw).not.toBeNull();
    // SAFETY: the persisted exclusion is JSON written by serializeUniverseSafetyExclusion.
    const refreshed = JSON.parse(exclusionRaw!) as { recordedAtMs: number; expiresAtMs: number };
    expect(refreshed.expiresAtMs).toBeGreaterThan(Date.now());
    expect(refreshed.recordedAtMs).toBeGreaterThan(expiredEntry!.recordedAtMs);
  }, 20_000);

  it("re-screens after ALLOW_TRANSFER_FEE_TOKENS flips on and clears the stale exclusion (#591)", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0 };
    const baseAdapter = countedAdapter(counters);
    const layer = makeTestLayer({
      adapter: {
        ...baseAdapter,
        getMintAuthorities: (mint: string) =>
          Effect.succeed(
            mint === TOKEN_Y
              ? {
                  mintAuthority: null,
                  freezeAuthority: null,
                  transferFeeEnabled: true,
                  tokenProgram: "token-2022" as const,
                  token2022Safe: true,
                  token2022RejectReasons: [],
                  token2022Extensions: ["TransferFeeConfig"],
                }
              : {
                  mintAuthority: null,
                  freezeAuthority: null,
                  transferFeeEnabled: false,
                  tokenProgram: "token" as const,
                  token2022Safe: true,
                  token2022RejectReasons: [],
                  token2022Extensions: [],
                },
          ),
      },
      blacklist: permissiveBlacklist,
      configOverrides: { allowTransferFeeTokens: true },
    });
    // Seeded under the OLD flag (fees disallowed): the fingerprint no longer
    // matches the current config, so the pool must re-screen, not stay out.
    const staleEntry = buildUniverseSafetyExclusion({
      poolAddress: POOL,
      tokenX: TOKEN_X,
      tokenY: TOKEN_Y,
      kind: "transfer-fee",
      reason: "leg TEST charges a transfer fee (ALLOW_TRANSFER_FEE_TOKENS not enabled)",
      allowTransferFeeTokens: false,
      nowMs: Date.now(),
    });
    expect(staleEntry).not.toBeNull();
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.setMetadata(
        `${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${POOL}`,
        serializeUniverseSafetyExclusion(staleEntry!),
      );
      yield* runProgramCycle(program, { cycles: 1, fallbackMs: 5_000 });
      const audit = yield* AuditService;
      return {
        decisions: yield* audit.getRecentDecisions(50),
        exclusionRaw: yield* db.getMetadata(`${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${POOL}`),
      };
    });
    const { decisions, exclusionRaw } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<{ poolAddress: string; reasoning: string }>;
            exclusionRaw: string | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(counters.poolStateCalls).toBe(1);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool.every((d) => !d.reasoning.includes("charges a transfer fee"))).toBe(true);
    // Clean re-screen clears the stale entry: later refreshes admit the pool.
    expect(exclusionRaw).toBeNull();
  }, 20_000);

  it("re-screens (and clears) when the seeded exclusion's mints no longer match the pool (#591)", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0 };
    const baseAdapter = countedAdapter(counters);
    const layer = makeTestLayer({
      adapter: baseAdapter,
      blacklist: permissiveBlacklist,
    });
    const wrongMintEntry = buildUniverseSafetyExclusion({
      poolAddress: POOL,
      tokenX: TOKEN_X,
      tokenY: "SomeOtherMint1111111111111111111111111111111",
      kind: "token2022",
      reason: "[token2022-screen] stale other-pair verdict",
      allowTransferFeeTokens: false,
      nowMs: Date.now(),
    });
    expect(wrongMintEntry).not.toBeNull();
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.setMetadata(
        `${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${POOL}`,
        serializeUniverseSafetyExclusion(wrongMintEntry!),
      );
      yield* runProgramCycle(program, { cycles: 1, fallbackMs: 5_000 });
      return yield* db.getMetadata(`${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${POOL}`);
    });
    const exclusionRaw = await Effect.runPromise(
      asOwner<Effect.Effect<string | null, Error, never>>(Effect.provide(test, layer)),
    );
    // Safe mints (adapter default) run the full path; the clean screen drops
    // the mismatched entry rather than letting it shadow the pool forever.
    expect(counters.poolStateCalls).toBe(1);
    expect(exclusionRaw).toBeNull();
  }, 20_000);

  it("never persists an exclusion for a transient mint-read failure (still fails closed live) (#591)", async () => {
    const counters = { poolStateCalls: 0, binArrayCalls: 0 };
    const baseAdapter = countedAdapter(counters);
    const layer = makeTestLayer({
      configOverrides: { paperTrading: false },
      adapter: {
        ...baseAdapter,
        getMintAuthorities: () => Effect.fail(new Error("RPC unreachable 429")),
      },
      blacklist: permissiveBlacklist,
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* runProgramCycle(program, { cycles: 1, fallbackMs: 5_000 });
      const audit = yield* AuditService;
      return {
        decisions: yield* audit.getRecentDecisions(50),
        exclusionRaw: yield* db.getMetadata(`${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${POOL}`),
      };
    });
    const { decisions, exclusionRaw } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<{
              poolAddress: string;
              reasoning: string;
              riskResult: { approved: boolean };
            }>;
            exclusionRaw: string | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool.length).toBeGreaterThan(0);
    expect(forPool[0]!.reasoning).toContain("[token2022-screen]");
    expect(forPool[0]!.riskResult.approved).toBe(false);
    // Transient failure: audits fail-closed this cycle, persists nothing —
    // the pool re-screens next cycle instead of being excluded for a TTL.
    expect(exclusionRaw).toBeNull();
  }, 20_000);
});

// ─── Wave 17: freeze-authority allowlist + smart screening ───────────────────

describe("freeze-authority allowlist + smart screening (Wave 17)", () => {
  const noBlacklist: BlacklistApi = {
    isDeployerBlacklisted: () => false,
    isTokenBlacklisted: () => false,
    checkPool: () => Effect.void,
  };

  it("processes a pool whose on-chain freeze-authority mint is on the trusted stablecoin allowlist", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getMintAuthorities: (mint: string) =>
          Effect.succeed({
            mintAuthority: null,
            // Freeze authority set on the USDC leg, which is allowlisted below.
            freezeAuthority: mint === TOKEN_Y ? "FreezeAuth1111111111111111111111111" : null,
          }),
      }),
      blacklist: noBlacklist,
      configOverrides: { stablecoinMints: new Set([TOKEN_Y]) },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool.length, "trusted freeze-enabled pool should still be processed").toBeGreaterThan(
      0,
    );
    expect(
      forPool.every((d) => d.riskResult.approved || d.reasoning.includes("[candidate-gate]")),
      `expected no screening rejection for an allowlisted freeze mint (only the downstream [candidate-gate] may reject on this heuristic fixture), got: ${stringifySafe(forPool.map((d) => d.riskResult))}`,
    ).toBe(true);
  }, 15_000);

  it("processes a pool whose Data-API freeze flag is on a stablecoin-listed mint", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      blacklist: noBlacklist,
      datapi: {
        getPoolData: () =>
          Effect.succeed(makeDatapiStats({ tokenXFreezeAuthorityDisabled: false })),
      },
      configOverrides: { stablecoinMints: new Set([TOKEN_X]) },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool.length, "trusted freeze-enabled pool should still be processed").toBeGreaterThan(
      0,
    );
    expect(
      forPool.every((d) => d.riskResult.approved),
      `expected no screening rejection for an allowlisted freeze mint, got: ${stringifySafe(forPool.map((d) => d.riskResult))}`,
    ).toBe(true);
  }, 15_000);

  it("passes an UNTRUSTED freeze-enabled pool to the pipeline when FREEZE_SMART_SCREENING is on", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getMintAuthorities: (mint: string) =>
          Effect.succeed({
            mintAuthority: null,
            freezeAuthority: mint === TOKEN_Y ? "FreezeAuth1111111111111111111111111" : null,
          }),
      }),
      blacklist: noBlacklist,
      // defaultAppConfig pins stablecoinMints empty → TOKEN_Y is untrusted.
      configOverrides: { freezeSmartScreening: true },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool.length,
      "smart-screened freeze pool should continue into the pipeline, not be rejected",
    ).toBeGreaterThan(0);
    expect(
      forPool.every((d) => d.riskResult.approved || d.reasoning.includes("[candidate-gate]")),
      `expected no safety rejection (only the downstream [candidate-gate] may reject on this heuristic fixture), got: ${stringifySafe(forPool.map((d) => d.riskResult))}`,
    ).toBe(true);
    expect(
      forPool.some((d) => d.reasoning.toLowerCase().includes("[safety]")),
      "smart pass-through must NOT write a rejected [safety] HOLD audit record",
    ).toBe(false);
  }, 15_000);

  it("rejects an UNTRUSTED freeze-enabled pool with an actionable hint when the flag is off", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getMintAuthorities: (mint: string) =>
          Effect.succeed({
            mintAuthority: null,
            freezeAuthority: mint === TOKEN_Y ? "FreezeAuth1111111111111111111111111" : null,
          }),
      }),
      blacklist: noBlacklist,
      // freezeSmartScreening defaults to false in defaultAppConfig.
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    const reasoning = forPool[0]!.reasoning.toLowerCase();
    expect(reasoning).toContain("freeze authority");
    expect(reasoning, "rejection must name the actionable remediation knobs").toContain(
      "stablecoin_mints",
    );
    expect(reasoning).toContain("freeze_smart_screening");
  }, 15_000);

  it("still rejects freeze on a stablecoin-addressed mint when the allowlist is explicitly empty", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        getMintAuthorities: (mint: string) =>
          Effect.succeed({
            mintAuthority: null,
            // Freeze authority on the USDC-addressed leg.
            freezeAuthority: mint === TOKEN_Y ? "FreezeAuth1111111111111111111111111" : null,
          }),
      }),
      blacklist: noBlacklist,
      // STABLECOIN_MINTS="" disables exemptions entirely.
      configOverrides: { stablecoinMints: new Set() },
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool).toHaveLength(1);
    expect(forPool[0]!.riskResult.approved).toBe(false);
    expect(forPool[0]!.reasoning.toLowerCase()).toContain("freeze authority");
  }, 15_000);
});

// ─── Wave 18: token-risk overlay (Jupiter + Data API is_verified) ────────────

// The overlay's module-level cache is keyed by mint and shared across tests, so
// every test starts from an empty cache (TOKEN_X/TOKEN_Y are reused constants).
beforeEach(() => {
  clearTokenRiskCache();
  clearGoPlusCache();
});

describe("token-risk overlay + freeze screening (Wave 18)", () => {
  const noBlacklist: BlacklistApi = {
    isDeployerBlacklisted: () => false,
    isTokenBlacklisted: () => false,
    checkPool: () => Effect.void,
  };

  function jupiterFetch(entries: ReadonlyArray<unknown>): () => void {
    return mockFetch(async () => new Response(JSON.stringify(entries), { status: 200 }));
  }

  function freezeOnLegY(): AdapterApi {
    return makeAdapter({
      getMintAuthorities: (mint: string) =>
        Effect.succeed({
          mintAuthority: null,
          freezeAuthority: mint === TOKEN_Y ? "FreezeAuth1111111111111111111111111" : null,
        }),
    });
  }

  it("(8) exempts a freeze-enabled untrusted leg the Data API marks is_verified (master off)", async () => {
    const recordedMemory: RecordedMemory[] = [];
    const layer = makeTestLayer({
      adapter: freezeOnLegY(),
      blacklist: noBlacklist,
      memoryRecorded: recordedMemory,
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: true }),
          ),
      },
      // master stays pinned false (default fixture) — the Data API verification
      // exemption does not require a Jupiter fetch.
    });

    const decisions = await runOneCycle(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(
      forPool.length,
      "Data-API-verified freeze pool should be processed, not rejected",
    ).toBeGreaterThan(0);
    expect(
      forPool.every((d) => d.riskResult.approved),
      `expected no safety rejection, got: ${stringifySafe(forPool.map((d) => d.riskResult))}`,
    ).toBe(true);
    const warnings = recordedMemory.filter((m) => m.category === "warning");
    expect(
      warnings.some((m) => m.content.toLowerCase().includes("verified")),
      `expected a Data API verification exemption warning, got: ${stringifySafe(warnings)}`,
    ).toBe(true);
  }, 15_000);

  it("(9) hard-rejects when Jupiter flags the untrusted freeze leg isSus", async () => {
    const restore = jupiterFetch([
      { address: TOKEN_Y, audit: { isSus: true }, isVerified: null, organicScore: 5 },
    ]);
    try {
      const layer = makeTestLayer({
        adapter: freezeOnLegY(),
        blacklist: noBlacklist,
        configOverrides: { jupiterTokenRiskEnabled: true },
      });

      const decisions = await runOneCycle(layer);
      const forPool = decisions.filter((d) => d.poolAddress === POOL);
      expect(forPool).toHaveLength(1);
      expect(forPool[0]!.riskResult.approved).toBe(false);
      const reasoning = forPool[0]!.reasoning.toLowerCase();
      expect(reasoning).toContain("suspicious");
      expect(reasoning).toContain(TOKEN_Y.toLowerCase());
    } finally {
      restore();
    }
  }, 15_000);

  it("(10) passes a freeze leg that Jupiter marks isVerified (and not isSus)", async () => {
    const restore = jupiterFetch([
      { address: TOKEN_Y, audit: { isSus: false }, isVerified: true, organicScoreLabel: "high" },
    ]);
    try {
      const layer = makeTestLayer({
        adapter: freezeOnLegY(),
        blacklist: noBlacklist,
        configOverrides: { jupiterTokenRiskEnabled: true },
      });

      const decisions = await runOneCycle(layer);
      const forPool = decisions.filter((d) => d.poolAddress === POOL);
      expect(
        forPool.length,
        "Jupiter-verified freeze pool should be processed, not rejected",
      ).toBeGreaterThan(0);
      expect(
        forPool.every((d) => d.riskResult.approved || d.reasoning.includes("[candidate-gate]")),
        `expected no safety rejection (only the downstream [candidate-gate] may reject on this heuristic fixture), got: ${stringifySafe(forPool.map((d) => d.riskResult))}`,
      ).toBe(true);
    } finally {
      restore();
    }
  }, 15_000);

  it("(11) a disabled overlay performs zero fetches and keeps the strict reject", async () => {
    let overlayCalls = 0;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const target = String(url as unknown);
      // Count only token-risk overlay requests (Jupiter/GoPlus). Unrelated
      // engine telemetry (e.g. the Prism Cloud agent-status report, which
      // fires when a local credentials.json exists) is not part of this
      // assertion's contract.
      if (target.includes("api.jup.ag") || target.includes("api.gopluslabs.io")) {
        overlayCalls += 1;
      }
      return new Response("[]", { status: 200 });
    });
    try {
      const layer = makeTestLayer({
        adapter: freezeOnLegY(),
        blacklist: noBlacklist,
        // master pinned false by the default fixture (jupiterTokenRiskEnabled).
      });

      const decisions = await runOneCycle(layer);
      const forPool = decisions.filter((d) => d.poolAddress === POOL);
      expect(forPool).toHaveLength(1);
      expect(forPool[0]!.riskResult.approved).toBe(false);
      expect(forPool[0]!.reasoning.toLowerCase()).toContain("freeze authority");
      expect(overlayCalls).toBe(0);
    } finally {
      restore();
    }
  }, 15_000);

  it("(13) a pool rejected by a local ENTER gate performs zero Jupiter fetches (token-risk consult deferred until local eligibility)", async () => {
    let jupiterCalls = 0;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      if (String(url as unknown).includes("api.jup.ag")) jupiterCalls += 1;
      // Served ONLY if the gate consults early (pre-fix behavior): this flag
      // would have stolen the audit reason from the local fee/IL gate.
      return new Response(JSON.stringify([{ address: TOKEN_Y, audit: { isSus: true } }]), {
        status: 200,
      });
    });
    try {
      const layer = makeTestLayer({
        adapter: makeAdapter({}),
        blacklist: noBlacklist,
        // feeIlRatio caps at 20 (strategy-service MAX_FEE_IL_RATIO), so a
        // floor of 25 guarantees the local [fee-il-gate] rejects this pool
        // deterministically, independent of computed metrics. The pool must be
        // a MEASURED source for the gate to act: feeIlRatioKnown now gates the
        // [fee-il-gate], so supply datapi stats (the propagation change that
        // stops fabricated heuristic ratios from rejecting entries).
        datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
        configOverrides: {
          jupiterTokenRiskEnabled: true,
          ilProtectionEnabled: true,
          minFeeIlRatio: 25,
        },
      });

      const decisions = await runOneCycle(layer);
      const forPool = decisions.filter((d) => d.poolAddress === POOL);
      expect(jupiterCalls, "locally-ineligible pool must not trigger a Jupiter consult").toBe(0);
      expect(forPool.length).toBeGreaterThan(0);
      const rejected = forPool.find((d) => !d.riskResult.approved);
      expect(rejected).toBeDefined();
      expect(rejected!.reasoning.toLowerCase()).toContain("fee-il");
    } finally {
      restore();
    }
  }, 15_000);

  it("(12) hard-rejects a Data-API-verified untrusted freeze leg when Jupiter flags it isSus (isSus beats verified)", async () => {
    // Freeze-enabled leg X is ALSO marked is_verified by the Data API. Under the
    // old datapiVerified-first ordering this leg would be exempted; isSus must be
    // checked first so the spoofed positive cannot cancel the hard reject.
    const restore = jupiterFetch([
      { address: TOKEN_X, audit: { isSus: true }, isVerified: true, organicScoreLabel: "high" },
    ]);
    try {
      const layer = makeTestLayer({
        adapter: makeAdapter({}),
        blacklist: noBlacklist,
        datapi: {
          getPoolData: () =>
            Effect.succeed(
              makeDatapiStats({ tokenXFreezeAuthorityDisabled: false, tokenXVerified: true }),
            ),
        },
        configOverrides: { jupiterTokenRiskEnabled: true },
      });

      const decisions = await runOneCycle(layer);
      const forPool = decisions.filter((d) => d.poolAddress === POOL);
      expect(forPool).toHaveLength(1);
      expect(forPool[0]!.riskResult.approved).toBe(false);
      const reasoning = forPool[0]!.reasoning.toLowerCase();
      expect(reasoning).toContain("suspicious");
      expect(reasoning).toContain(TOKEN_X.toLowerCase());
    } finally {
      restore();
    }
  }, 15_000);

  it("(14) an allocation-dead pool performs zero Jupiter fetches (token-risk is the final ENTER gate, after allocation)", async () => {
    let jupiterCalls = 0;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      if (String(url as unknown).includes("api.jup.ag")) jupiterCalls += 1;
      // Served ONLY if the allocation-dead pool consults early (pre-fix order):
      // this isSus flag would have stolen the audit reason from the allocation
      // gate. With allocation first, it is never observed.
      return new Response(JSON.stringify([{ address: TOKEN_X, audit: { isSus: true } }]), {
        status: 200,
      });
    });
    try {
      const layer = makeTestLayer({
        // Clean legs (no freeze / no blacklist): the pool passes screening and,
        // with the strong Data-API stats below, every local ENTER predicate, so
        // it reaches the allocation gate. Pinning maxPerPoolAllocationPct to 0
        // (config min is 0) zeroes the per-pool headroom so allocation rejects
        // deterministically — independent of wallet balance, TVL or metrics.
        adapter: makeAdapter({}),
        blacklist: noBlacklist,
        datapi: {
          getPoolData: () =>
            Effect.succeed(
              makeDatapiStats({ tvlUsd: 200_000, volume24hUsd: 40_000, fees24hUsd: 800 }),
            ),
        },
        configOverrides: {
          jupiterTokenRiskEnabled: true,
          maxPerPoolAllocationPct: 0,
        },
      });

      const decisions = await runOneCycle(layer);
      const forPool = decisions.filter((d) => d.poolAddress === POOL);
      expect(jupiterCalls, "allocation-dead pool must not trigger a Jupiter consult").toBe(0);
      const rejected = forPool.find((d) => !d.riskResult.approved);
      expect(
        rejected,
        `expected an alloc-gate rejection, got: ${stringifySafe(forPool)}`,
      ).toBeDefined();
      expect(rejected!.reasoning).toContain("alloc-gate");
    } finally {
      restore();
    }
  }, 15_000);

  it("(15) a blacklisted freeze-enabled pool rejects deterministically with zero Jupiter fetches (local blacklist precedes the overlay consult)", async () => {
    writeBlacklistFiles([], [TOKEN_Y]);
    let jupiterCalls = 0;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      if (String(url as unknown).includes("api.jup.ag")) jupiterCalls += 1;
      // Served ONLY if the overlay is consulted before the blacklist gate
      // (pre-fix order): this isSus flag would have stolen the audit reason
      // from the deterministic blacklist rejection.
      return new Response(JSON.stringify([{ address: TOKEN_Y, audit: { isSus: true } }]), {
        status: 200,
      });
    });
    try {
      const layer = makeTestLayer({
        // Untrusted freeze-enabled leg Y (freeze authority on TOKEN_Y, empty
        // stablecoin allowlist) AND TOKEN_Y is in the loaded token blacklist.
        adapter: freezeOnLegY(),
        blacklist: Effect.runSync(
          Effect.provide(
            Effect.gen(function* () {
              return yield* BlacklistService;
            }),
            BlacklistLive({ deployerBlacklistPath: deployerPath, tokenBlacklistPath: tokenPath }),
          ),
        ),
        configOverrides: { jupiterTokenRiskEnabled: true },
      });

      const decisions = await runOneCycle(layer);
      const forPool = decisions.filter((d) => d.poolAddress === POOL);
      expect(
        jupiterCalls,
        "blacklisted pool must reject before the token-risk overlay consult",
      ).toBe(0);
      expect(forPool).toHaveLength(1);
      expect(forPool[0]!.riskResult.approved).toBe(false);
      expect(forPool[0]!.reasoning.toLowerCase()).toContain("blacklist");
    } finally {
      restore();
    }
  }, 15_000);

  it("(16) smart screening cannot rescue a blacklisted freeze-enabled pool (blacklist gate runs first)", async () => {
    writeBlacklistFiles([], [TOKEN_Y]);
    let jupiterCalls = 0;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      if (String(url as unknown).includes("api.jup.ag")) jupiterCalls += 1;
      return new Response("[]", { status: 200 });
    });
    try {
      const layer = makeTestLayer({
        adapter: freezeOnLegY(),
        blacklist: Effect.runSync(
          Effect.provide(
            Effect.gen(function* () {
              return yield* BlacklistService;
            }),
            BlacklistLive({ deployerBlacklistPath: deployerPath, tokenBlacklistPath: tokenPath }),
          ),
        ),
        // FREEZE_SMART_SCREENING=true passes UNKNOWN freeze legs on — but the
        // blacklist gate now runs first, so this pool never reaches the
        // overlay/smart-screening branch.
        configOverrides: { jupiterTokenRiskEnabled: true, freezeSmartScreening: true },
      });

      const decisions = await runOneCycle(layer);
      const forPool = decisions.filter((d) => d.poolAddress === POOL);
      expect(
        jupiterCalls,
        "blacklisted pool must reject before the token-risk overlay consult",
      ).toBe(0);
      expect(forPool).toHaveLength(1);
      expect(forPool[0]!.riskResult.approved).toBe(false);
      expect(forPool[0]!.reasoning.toLowerCase()).toContain("blacklist");
    } finally {
      restore();
    }
  }, 15_000);

  it("(17) BR24 lazy GoPlus hard-risk rejects before the Data-API verified exemption", async () => {
    let goPlusTokenCalls = 0;
    let goPlusSecurityCalls = 0;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const target = String(url as unknown);
      if (target.includes("api.jup.ag")) {
        return new Response(
          JSON.stringify([
            {
              address: TOKEN_Y,
              audit: { isSus: false },
              isVerified: true,
              organicScoreLabel: "high",
            },
          ]),
          { status: 200 },
        );
      }
      if (target.includes("api.gopluslabs.io/api/v1/token")) {
        goPlusTokenCalls += 1;
        return new Response(JSON.stringify({ result: { access_token: "tok", expires_in: 3600 } }), {
          status: 200,
        });
      }
      if (target.includes("/api/v1/solana/token_security")) {
        goPlusSecurityCalls += 1;
        return new Response(JSON.stringify({ result: { [TOKEN_Y]: { none_transferable: "1" } } }), {
          status: 200,
        });
      }
      return new Response("[]", { status: 200 });
    });
    try {
      const layer = makeTestLayer({
        adapter: freezeOnLegY(),
        blacklist: noBlacklist,
        datapi: {
          getPoolData: () =>
            Effect.succeed(
              makeDatapiStats({ tokenYFreezeAuthorityDisabled: false, tokenYVerified: true }),
            ),
        },
        configOverrides: {
          jupiterTokenRiskEnabled: true,
          goPlusTokenRiskEnabled: true,
          goPlusApiKey: "app-key",
          goPlusApiSecret: "app-secret",
          goPlusTokenRiskCacheTtlMin: 30,
        },
      });

      const decisions = await runOneCycle(layer);
      const forPool = decisions.filter((d) => d.poolAddress === POOL);
      expect(goPlusTokenCalls).toBe(1);
      expect(goPlusSecurityCalls).toBe(1);
      expect(forPool).toHaveLength(1);
      expect(forPool[0]!.riskResult.approved).toBe(false);
      const reasoning = forPool[0]!.reasoning.toLowerCase();
      expect(reasoning).toContain("goplus");
      expect(reasoning).toContain(TOKEN_Y.toLowerCase());
      expect(reasoning).toContain("contract-level risk");
    } finally {
      restore();
    }
  }, 15_000);
});
