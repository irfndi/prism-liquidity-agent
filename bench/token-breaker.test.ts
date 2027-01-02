import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { DbLive } from "../engine/db-service.js";
import { program } from "../engine/program.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import {
  AdapterService,
  BlacklistService,
  AuditService,
  ScreenerService,
  DbService,
  type DbApi,
  RevenueConfigService,
  AgentStateService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  AlertService,
  type AdapterApi,
  type GeckoTerminalApi,
  type MeteoraDatapiApi,
  type MeteoraPoolStats,
} from "../engine/services.js";
import type { PoolState } from "../engine/types.js";
import {
  defaultAppConfig,
  makePool,
  makeBinArray,
  makePosition,
  asOwner,
  runProgramCycle,
} from "./helpers.js";

// ─── Token-level execution-failure breaker (Robinhood rule 12) ──────────────
// A genuine live EXIT failure on a pool arms `token_block:<mint>` for its
// non-base legs; every ENTER gate then rejects new deployment into ANY pool
// holding a blocked leg for `tokenFailureBlockMs` (production default 1h,
// wired from TOKEN_FAILURE_BLOCK_MS in engine/config/sections/market-scan.ts).

// Exit-pool legs: TOKEN_A + TOKEN_B. SHARED_POOL reuses TOKEN_A (must be
// blocked); CLEAN_POOL uses TOKEN_C/TOKEN_D (must stay free).
const TOKEN_A = "TokenABroken11111111111111111111111111111";
const TOKEN_B = "TokenBBroken11111111111111111111111111111";
const TOKEN_C = "TokenCClean1111111111111111111111111111111";
const TOKEN_D = "TokenDClean1111111111111111111111111111111";

const EXIT_POOL = "ExitPoolToken111111111111111111111111111111";
const SHARED_POOL = "SharedTokenPool1111111111111111111111111111";
const CLEAN_POOL = "CleanTokenPool1111111111111111111111111111";

const EXIT_POSITION_ID = "mock-pos-exit";

type MintAuthorities = { mintAuthority: string | null; freezeAuthority: string | null };
const NO_AUTHORITIES: MintAuthorities = { mintAuthority: null, freezeAuthority: null };

// A strong Data API payload: passes pre-filter, candidate conditions and the
// weighted-score threshold (the same fixture the ENTER-tail tests use).
function makeDatapiStats(overrides: Partial<MeteoraPoolStats> = {}): MeteoraPoolStats {
  return {
    address: EXIT_POOL,
    name: "TEST",
    tvlUsd: 200_000,
    volume24hUsd: 40_000,
    fees24hUsd: 400,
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

function makeProgramAdapter(
  pools: Map<string, PoolState>,
  overrides: Partial<AdapterApi> = {},
): AdapterApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    // hasWallet=true so live EXITs reach exitPosition (the real failure
    // path); getWalletAddress=null keeps reconcilePositions a no-op (it
    // early-returns on a null address) so seeded positions survive.
    hasWallet: () => true,
    getWalletAddress: () => null,
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getWalletHoldings: () =>
      Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
    getNativeSolBalance: () => Effect.succeed(10_000_000_000n), // 10 SOL — clears the live-ENTER SOL floor
    getPoolState: (addr: string) => {
      const pool = pools.get(addr);
      return pool ? Effect.succeed(pool) : Effect.fail(new Error(`unknown pool ${addr}`));
    },
    getBinArray: () => Effect.succeed(makeBinArray()),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () =>
      Effect.succeed({
        estimatedFeesUsd: 0,
        estimatedCostUsd: 0,
        netBenefitUsd: 0,
        source: "pool-heuristic" as const,
      }),
    enterPosition: (_pool: string, _l: number, _u: number, sizeUsd: number) =>
      Effect.succeed({
        positionPubKey: "mock-pos",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: sizeUsd / 2,
        amountYUsd: sizeUsd / 2,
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
      Effect.succeed({ skipped: true, skipReason: "none", txSignatures: [], rewards: [] }),
    discoverPools: () => Effect.succeed([]),
    reportFeeCollection: () => Effect.void,
    swapUSDCForSOL: () => Effect.void,
    getTokenBalance: () => Effect.succeed(0n),
    getTokenPrices: () => Effect.succeed({}),
    getTokenDecimals: () => Effect.succeed(9),
    quoteSwapUSDCForToken: () => Effect.succeed({}),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    getMintAuthorities: () => Effect.succeed(NO_AUTHORITIES),
    ...overrides,
  } as AdapterApi;
}

function makeProgramLayer(opts: {
  adapter: AdapterApi;
  datapi?: MeteoraDatapiApi;
  configOverrides?: Partial<AppConfig>;
  agentStateLayer?: Layer.Layer<AgentStateService, never, never>;
  gecko?: GeckoTerminalApi;
}) {
  const config = defaultAppConfig({
    paperTrading: true,
    agentHttpPort: 0,
    autoUpdate: false,
    scanIntervalMs: 600_000,
    ...opts.configOverrides,
  });
  const dbLayer = DbLive(":memory:");
  return Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, opts.adapter),
    StrategyLive,
    Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: config.confidenceThreshold,
      maxRebalanceRangeBins: config.maxRebalanceRangeBins,
      stopLossPct: config.stopLossPct,
      maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
      maxPositionsPerPool: config.maxPositionsPerPool,
    }),
    Layer.succeed(BlacklistService, {
      isDeployerBlacklisted: () => false,
      isTokenBlacklisted: () => false,
      checkPool: () => Effect.void,
    }),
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
    opts.agentStateLayer ?? AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(EntryPrepService, { prepareEntryTokens: () => Effect.succeed(undefined) }),
    Layer.succeed(MeteoraDatapiService, opts.datapi ?? { getPoolData: () => Effect.succeed(null) }),
    Layer.succeed(GeckoTerminalService, opts.gecko ?? { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

/** The three pools under test: EXIT (fails), SHARED (shares a leg), CLEAN. */
function makePools(): Map<string, PoolState> {
  return new Map([
    [
      EXIT_POOL,
      makePool({
        address: EXIT_POOL,
        tokenX: TOKEN_A,
        tokenY: TOKEN_B,
        tokenXSymbol: "TOK_A",
        tokenYSymbol: "TOK_B",
        tvlUsd: 60_000, // → -40% vs the 100k previous snapshot (threshold 30%)
      }),
    ],
    [
      SHARED_POOL,
      makePool({
        address: SHARED_POOL,
        tokenX: TOKEN_A,
        tokenY: TOKEN_C,
        tokenXSymbol: "TOK_A",
        tokenYSymbol: "TOK_C",
      }),
    ],
    [
      CLEAN_POOL,
      makePool({
        address: CLEAN_POOL,
        tokenX: TOKEN_C,
        tokenY: TOKEN_D,
        tokenXSymbol: "TOK_C",
        tokenYSymbol: "TOK_D",
      }),
    ],
  ]);
}

function makeDatapi(): MeteoraDatapiApi {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === EXIT_POOL
          ? makeDatapiStats({
              address: EXIT_POOL,
              tvlUsd: 60_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
            })
          : addr === SHARED_POOL || addr === CLEAN_POOL
            ? makeDatapiStats({
                address: addr,
                volume24hUsd: 200_000,
                fees24hUsd: 2_000,
              })
            : null,
      ),
  };
}

/** Seed an open position on EXIT_POOL plus the dropped-TVL snapshot that triggers it. */
function seedFailingExit(db: DbApi): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    yield* db.savePosition(
      makePosition({
        poolAddress: EXIT_POOL,
        positionPubKey: EXIT_POSITION_ID,
        depositedUsd: 1000,
        currentValueUsd: 1000,
      }),
    );
    yield* db.saveSnapshot({
      poolAddress: EXIT_POOL,
      timestamp: Date.now() - 600_000,
      activeBinId: 5000,
      tvlUsd: 100_000, // → -40% vs current 60k (threshold 30%)
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "TOK_A",
      tokenYSymbol: "TOK_B",
      statsSource: "datapi",
      binArray: makeBinArray(),
    });
  });
}

/** Close the failed position so a second cycle has no EXIT to re-arm the block. */
function closeExitPosition(db: DbApi): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    yield* db.closePosition(EXIT_POSITION_ID, 0);
  });
}

type TokenBlocks = {
  [TOKEN_A]: string | null;
  [TOKEN_B]: string | null;
  [TOKEN_C]: string | null;
  [TOKEN_D]: string | null;
};

/** Read the token_block metadata rows (null when absent). */
function readTokenBlocks(db: DbApi): Effect.Effect<TokenBlocks, never> {
  return Effect.gen(function* () {
    const read = (mint: string) =>
      db.getMetadata(`token_block:${mint}`).pipe(Effect.catch(() => Effect.succeed(null)));
    const [a, b, c, d] = yield* Effect.all([
      read(TOKEN_A),
      read(TOKEN_B),
      read(TOKEN_C),
      read(TOKEN_D),
    ]);
    return { [TOKEN_A]: a, [TOKEN_B]: b, [TOKEN_C]: c, [TOKEN_D]: d };
  });
}

// Each test constructs its layer explicitly and provides it once; the single
// provide means ONE DbLive(":memory:") instance is shared by the program run,
// the metadata reads and both cycles of the expiry test.
function provideLayer<R, E, Req>(
  test: Effect.Effect<R, E, Req>,
  layer: Layer.Layer<never, never, never>,
): Promise<R> {
  return Effect.runPromise(asOwner<Effect.Effect<R, Error, never>>(Effect.provide(test, layer)));
}

describe("token-level execution-failure breaker (Robinhood rule 12)", () => {
  it("(a)+(b)+(c): failed EXIT blocks both legs; shared legs get [token-block] and clean legs wait for wallet reconciliation", async () => {
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter(makePools(), {
        exitPosition: () => Effect.fail(new Error("close tx failed")),
      }),
      datapi: makeDatapi(),
      configOverrides: {
        paperTrading: false,
        watchlistPools: [EXIT_POOL, SHARED_POOL, CLEAN_POOL],
        tvlDropExitPct: 0.3,
        tokenFailureBlockMs: 3_600_000,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* seedFailingExit(db);
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      const blocks = yield* readTokenBlocks(db);
      return { decisions, blocks };
    });

    // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
    const { decisions, blocks } = await provideLayer(test, layer as never);

    // (a) the genuine live EXIT failed on EXIT_POOL...
    const failedExit = decisions.find(
      (d) => d.poolAddress === EXIT_POOL && d.action === "EXIT" && !d.executed,
    );
    expect(failedExit, "the live EXIT must have been attempted and failed").toBeDefined();

    // ...and armed a token block for BOTH of its legs, and only its legs.
    expect(blocks[TOKEN_A], "token_block for the failed EXIT's X leg must be set").not.toBeNull();
    expect(blocks[TOKEN_B], "token_block for the failed EXIT's Y leg must be set").not.toBeNull();
    expect(blocks[TOKEN_C], "unrelated leg must not be blocked").toBeNull();
    expect(blocks[TOKEN_D], "unrelated leg must not be blocked").toBeNull();

    // (b) an ENTER into a DIFFERENT pool sharing a blocked leg is rejected
    // with the [token-block] tag and never executes.
    const sharedEnter = decisions.find(
      (d) => d.poolAddress === SHARED_POOL && d.action === "ENTER",
    );
    expect(sharedEnter, "the shared-leg pool must produce an ENTER decision").toBeDefined();
    expect(sharedEnter!.reasoning, "rejection must carry the [token-block] tag").toContain(
      "[token-block]",
    );
    expect(sharedEnter!.executed, "a blocked-token ENTER must never execute").toBe(false);

    // (c) clean legs are not token-blocked, but the unknown close still makes
    // wallet-plus-position equity uncertain for the rest of this cycle.
    const cleanEnter = decisions.find((d) => d.poolAddress === CLEAN_POOL && d.action === "ENTER");
    expect(cleanEnter, "the clean pool must produce an ENTER decision").toBeDefined();
    expect(cleanEnter!.reasoning).not.toContain("[token-block]");
    expect(cleanEnter!.reasoning).toContain("[wallet-refresh]");
    expect(cleanEnter!.executed, "clean-token ENTER must wait for chain reconciliation").toBe(
      false,
    );
  }, 20_000);

  it("(d): the block expires after tokenFailureBlockMs and the ENTER proceeds", async () => {
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter(makePools(), {
        exitPosition: () => Effect.fail(new Error("close tx failed")),
      }),
      datapi: makeDatapi(),
      configOverrides: {
        paperTrading: false,
        watchlistPools: [EXIT_POOL, SHARED_POOL, CLEAN_POOL],
        tvlDropExitPct: 0.3,
        // Wide enough that the block stays active for the whole first cycle
        // even under a loaded CI scan loop; expiry is exercised deterministically
        // below by rewriting the metadata expiry rows to the past.
        tokenFailureBlockMs: 60_000,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      // Cycle 1: the failed EXIT arms the block and the shared-leg ENTER is
      // rejected while it is active.
      yield* seedFailingExit(db);
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions1 = yield* audit.getRecentDecisions(200);

      // Expire the block deterministically, close the failed position so no
      // cycle-2 EXIT re-arms it, then run a fresh cycle on the same DB.
      yield* db.setMetadata(`token_block:${TOKEN_A}`, "0");
      yield* db.setMetadata(`token_block:${TOKEN_B}`, "0");
      yield* closeExitPosition(db);
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const decisions2 = yield* audit.getRecentDecisions(200);
      return { decisions1, decisions2 };
    });

    // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
    const { decisions1, decisions2 } = await provideLayer(test, layer as never);

    const rejected1 = decisions1.find(
      (d) =>
        d.poolAddress === SHARED_POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[token-block]"),
    );
    expect(rejected1, "shared-leg ENTER must be rejected while the block is active").toBeDefined();

    const sharedEnter2 = decisions2.find(
      (d) => d.poolAddress === SHARED_POOL && d.action === "ENTER" && d.executed,
    );
    expect(sharedEnter2, "after expiry the shared-leg pool must ENTER and execute").toBeDefined();
    expect(sharedEnter2!.reasoning, "expired block must not reject the ENTER").not.toContain(
      "[token-block]",
    );
  }, 20_000);
});

// ─── Rug-token breaker (catastrophic realized loss) ────────────────────────
// A position closed at a catastrophic realized loss (default ≥50% of its cost
// basis) marks a rug/drained token: the engine arms `token_rug_block:<mint>`
// for the NON-STABLE legs only and blocks re-entry into that token (any pool
// holding it), while the stable base leg stays free so USDC/SOL are never
// locked out of every other pool.

// Rug pool legs: RUG_TOKEN (the drained token) + RUG_BASE (an operator-declared
// stable, via stablecoinMints override). RUG_SHARED reuses RUG_TOKEN (must be
// blocked); RUG_BASE_POOL reuses RUG_BASE (must stay free).
const RUG_TOKEN = "RugTokenEvil1111111111111111111111111111111";
const RUG_BASE = "RugBaseStable111111111111111111111111111111";
const RUG_POOL = "RugPoolDead11111111111111111111111111111111";
const RUG_SHARED_POOL = "RugSharedTokenPool11111111111111111111111";
const RUG_BASE_POOL = "RugBaseTokenPool1111111111111111111111111";

function makeRugPools(): Map<string, PoolState> {
  return new Map([
    [
      RUG_POOL,
      makePool({
        address: RUG_POOL,
        tokenX: RUG_TOKEN,
        tokenY: RUG_BASE,
        tokenXSymbol: "RUG",
        tokenYSymbol: "BASE",
        tvlUsd: 60_000, // → -40% vs the 100k previous snapshot (threshold 30%)
      }),
    ],
    [
      RUG_SHARED_POOL,
      makePool({
        address: RUG_SHARED_POOL,
        tokenX: RUG_TOKEN,
        tokenY: TOKEN_C,
        tokenXSymbol: "RUG",
        tokenYSymbol: "TOK_C",
      }),
    ],
    [
      RUG_BASE_POOL,
      makePool({
        address: RUG_BASE_POOL,
        tokenX: RUG_BASE,
        tokenY: TOKEN_D,
        tokenXSymbol: "BASE",
        tokenYSymbol: "TOK_D",
      }),
    ],
  ]);
}

/** Strong stats for the two pools that must reach the ENTER gate this cycle. */
function makeRugDatapi(): MeteoraDatapiApi {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === RUG_POOL
          ? makeDatapiStats({
              address: RUG_POOL,
              tvlUsd: 60_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
            })
          : addr === RUG_SHARED_POOL || addr === RUG_BASE_POOL
            ? makeDatapiStats({ address: addr })
            : null,
      ),
  };
}

/** Seed a position on `poolAddress` (default RUG_POOL) for a rug-close test. */
function seedRugExit(
  db: DbApi,
  poolAddress: string = RUG_POOL,
  positionOverrides: Partial<Parameters<typeof makePosition>[0]> = {},
): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    yield* db.savePosition(
      makePosition({
        poolAddress,
        positionPubKey: "mock-rug-pos",
        positionId: "mock-rug-pos",
        depositedUsd: 1000,
        currentValueUsd: 50,
        ...positionOverrides,
      }),
    );
    yield* db.saveSnapshot({
      poolAddress,
      timestamp: Date.now() - 600_000,
      activeBinId: 5000,
      tvlUsd: 100_000, // → -40% vs current 60k (threshold 30%)
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "RUG",
      tokenYSymbol: "BASE",
      statsSource: "datapi",
      binArray: makeBinArray(),
    });
  });
}

/** Read the token_rug_block metadata rows for the two rug-pool legs. */
function readRugBlocks(
  db: DbApi,
): Effect.Effect<{ [RUG_TOKEN]: string | null; [RUG_BASE]: string | null }, never> {
  return Effect.gen(function* () {
    const read = (mint: string) =>
      db.getMetadata(`token_rug_block:${mint}`).pipe(Effect.catch(() => Effect.succeed(null)));
    const [rug, base] = yield* Effect.all([read(RUG_TOKEN), read(RUG_BASE)]);
    return { [RUG_TOKEN]: rug, [RUG_BASE]: base };
  });
}

describe("rug-token breaker (catastrophic realized loss)", () => {
  it("arms token_rug_block for the non-stable leg only and blocks re-entry into the drained token", async () => {
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter(makeRugPools(), {
        // A successful live EXIT that withdraws only $50 of the $1000 basis →
        // realized -95% → the rug threshold (default 50%) arms the block.
        exitPosition: () => Effect.succeed({ txSignature: "mock-tx", withdrawnUsd: 50 }),
      }),
      datapi: makeRugDatapi(),
      configOverrides: {
        paperTrading: false,
        watchlistPools: [RUG_POOL, RUG_SHARED_POOL, RUG_BASE_POOL],
        tvlDropExitPct: 0.3,
        stablecoinMints: new Set([RUG_BASE]),
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* seedRugExit(db);
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      const blocks = yield* readRugBlocks(db);
      return { decisions, blocks };
    });

    // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
    const { decisions, blocks } = await provideLayer(test, layer as never);

    expect(blocks[RUG_TOKEN], "drained token must be rug-blocked").not.toBeNull();
    expect(blocks[RUG_BASE], "stable base leg must NOT be rug-blocked").toBeNull();

    const sharedEnter = decisions.find(
      (d) => d.poolAddress === RUG_SHARED_POOL && d.action === "ENTER",
    );
    expect(sharedEnter, "shared-rugged-leg pool must reach the ENTER gate").toBeDefined();
    expect(sharedEnter!.reasoning, "shared-rugged-leg ENTER must carry [token-block]").toContain(
      "[token-block]",
    );
    expect(sharedEnter!.executed, "shared-rugged-leg ENTER must never execute").toBe(false);

    const baseEnter = decisions.find(
      (d) => d.poolAddress === RUG_BASE_POOL && d.action === "ENTER",
    );
    expect(baseEnter, "stable-base pool must reach the ENTER gate").toBeDefined();
    expect(baseEnter!.reasoning, "stable-base pool must not be token-blocked").not.toContain(
      "[token-block]",
    );
  }, 20_000);

  it("live rug EXIT arms RUG_TOKEN with the configured rugTokenBlockMs and never USDC", async () => {
    const usdcRugPool = "RugUsdcPool111111111111111111111111111111";
    const sharedRugPool = "RugUsdcSharedPool11111111111111111111111";
    const cleanUsdcPool = "CleanUsdcPairPool11111111111111111111111";
    const pools = new Map<string, PoolState>([
      [
        usdcRugPool,
        makePool({
          address: usdcRugPool,
          tokenX: RUG_TOKEN,
          tokenY: USDC_MINT,
          tokenXSymbol: "RUG",
          tokenYSymbol: "USDC",
          tvlUsd: 60_000,
          currentPrice: 150,
        }),
      ],
      [
        sharedRugPool,
        makePool({
          address: sharedRugPool,
          tokenX: RUG_TOKEN,
          tokenY: TOKEN_C,
          tokenXSymbol: "RUG",
          tokenYSymbol: "TOK_C",
        }),
      ],
      [
        cleanUsdcPool,
        makePool({
          address: cleanUsdcPool,
          tokenX: USDC_MINT,
          tokenY: TOKEN_D,
          tokenXSymbol: "USDC",
          tokenYSymbol: "TOK_D",
        }),
      ],
    ]);
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter(pools, {
        exitPosition: () => Effect.succeed({ txSignature: "mock-tx", withdrawnUsd: 50 }),
      }),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(
            addr === usdcRugPool
              ? makeDatapiStats({
                  address: addr,
                  tvlUsd: 60_000,
                  volume24hUsd: 30_000,
                  fees24hUsd: 300,
                })
              : addr === sharedRugPool || addr === cleanUsdcPool
                ? makeDatapiStats({ address: addr })
                : null,
          ),
      },
      configOverrides: {
        paperTrading: false,
        watchlistPools: [usdcRugPool, sharedRugPool, cleanUsdcPool],
        tvlDropExitPct: 0.3,
        stablecoinMints: new Set([USDC_MINT]),
        rugExitLossPct: 0.5,
        // Deliberately far from the 7d literal fallback so dropping the knob
        // fails the exact window bounds below.
        rugTokenBlockMs: 120_000,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* seedRugExit(db, usdcRugPool, { entryPriceUsd: 150 });
      const beforeMs = Date.now();
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const afterMs = Date.now();
      const rugExpiryRaw = yield* db
        .getMetadata(`token_rug_block:${RUG_TOKEN}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const usdcRugRaw = yield* db
        .getMetadata(`token_rug_block:${USDC_MINT}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return { decisions, beforeMs, afterMs, rugExpiryRaw, usdcRugRaw };
    });

    // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
    const r = await provideLayer(test, layer as never);

    expect(r.rugExpiryRaw, "drained RUG_TOKEN must be rug-blocked").not.toBeNull();
    const expiry = Number(r.rugExpiryRaw);
    expect(
      expiry,
      "rug block expiry must be computed from the configured 120s window, never the 7d fallback",
    ).toBeGreaterThanOrEqual(r.beforeMs + 120_000);
    expect(expiry).toBeLessThanOrEqual(r.afterMs + 120_000);
    expect(r.usdcRugRaw, "USDC base leg must never be rug-blocked").toBeNull();

    const sharedEnter = r.decisions.find(
      (d) => d.poolAddress === sharedRugPool && d.action === "ENTER",
    );
    expect(sharedEnter?.reasoning).toContain("[token-block]");
    expect(sharedEnter?.executed).toBe(false);

    for (const d of r.decisions.filter((x) => x.poolAddress === cleanUsdcPool)) {
      expect(d.reasoning).not.toContain(`[token-block] token ${USDC_MINT}`);
    }
  }, 20_000);

  it("paper rug EXIT shares the same rugTokenBlockMs window and stablecoin exemption", async () => {
    const usdcRugPool = "PaperRugUsdcPool1111111111111111111111111";
    const pools = new Map<string, PoolState>([
      [
        usdcRugPool,
        makePool({
          address: usdcRugPool,
          tokenX: RUG_TOKEN,
          tokenY: USDC_MINT,
          tokenXSymbol: "RUG",
          tokenYSymbol: "USDC",
          tvlUsd: 60_000,
          currentPrice: 30,
        }),
      ],
    ]);
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter(pools),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(
            addr === usdcRugPool
              ? makeDatapiStats({
                  address: addr,
                  tvlUsd: 60_000,
                  volume24hUsd: 30_000,
                  fees24hUsd: 300,
                })
              : null,
          ),
      },
      configOverrides: {
        paperTrading: true,
        watchlistPools: [usdcRugPool],
        tvlDropExitPct: 0.3,
        stablecoinMints: new Set([USDC_MINT]),
        rugExitLossPct: 0.5,
        rugTokenBlockMs: 95_000,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      // Synthetic paper identity (no on-chain pubkey) and single-sided X entry
      // so tokenX dropping 150 -> 30 loses ~80% of the $1000 mark.
      yield* seedRugExit(db, usdcRugPool, {
        positionPubKey: null,
        positionId: "paper-rug-pos-1",
        entryPriceUsd: 150,
        entryAmountXUsd: 1000,
        entryAmountYUsd: 0,
      });
      const beforeMs = Date.now();
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const afterMs = Date.now();
      const rugExpiryRaw = yield* db
        .getMetadata(`token_rug_block:${RUG_TOKEN}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const usdcRugRaw = yield* db
        .getMetadata(`token_rug_block:${USDC_MINT}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const row = yield* db.getPosition("paper-rug-pos-1");
      return { beforeMs, afterMs, rugExpiryRaw, usdcRugRaw, row };
    });

    // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
    const r = await provideLayer(test, layer as never);
    expect(
      r.row?.paperExitedAt != null && r.row.realizedPnlUsd !== null && r.row.realizedPnlUsd <= -500,
      `paper close must realize >50% loss, got paperExitedAt=${r.row?.paperExitedAt} realized=${r.row?.realizedPnlUsd}`,
    ).toBe(true);
    expect(r.rugExpiryRaw, "paper rug close must arm RUG_TOKEN").not.toBeNull();
    const expiry = Number(r.rugExpiryRaw);
    expect(expiry).toBeGreaterThanOrEqual(r.beforeMs + 95_000);
    expect(expiry).toBeLessThanOrEqual(r.afterMs + 95_000);
    expect(r.usdcRugRaw).toBeNull();
  }, 20_000);
});

describe("token-block read-side base-leg exemption (findBlockedToken)", () => {
  it("ignores stale token_block/token_rug_block rows on USDC and SOL while still blocking non-base legs", async () => {
    const usdcLegPool = "UsdcLegCleanPool1111111111111111111111111";
    const solLegPool = "SolLegCleanPool111111111111111111111111111";
    const nonBasePool = "NonBaseBlockedPool111111111111111111111111";
    const pools = new Map<string, PoolState>([
      [
        usdcLegPool,
        makePool({
          address: usdcLegPool,
          tokenX: TOKEN_C,
          tokenY: USDC_MINT,
          tokenXSymbol: "TOK_C",
          tokenYSymbol: "USDC",
        }),
      ],
      [
        solLegPool,
        makePool({
          address: solLegPool,
          tokenX: TOKEN_D,
          tokenY: SOL_MINT,
          tokenXSymbol: "TOK_D",
          tokenYSymbol: "SOL",
        }),
      ],
      [
        nonBasePool,
        makePool({
          address: nonBasePool,
          tokenX: TOKEN_A,
          tokenY: TOKEN_B,
          tokenXSymbol: "TOK_A",
          tokenYSymbol: "TOK_B",
        }),
      ],
    ]);
    const layer = makeProgramLayer({
      adapter: makeProgramAdapter(pools),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(
            addr === usdcLegPool || addr === solLegPool || addr === nonBasePool
              ? makeDatapiStats({ address: addr })
              : null,
          ),
      },
      configOverrides: {
        paperTrading: false,
        watchlistPools: [usdcLegPool, solLegPool, nonBasePool],
        stablecoinMints: new Set([USDC_MINT]),
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      // Simulate DB rows written under a prior STABLECOIN_MINTS="" config (or
      // legacy writer): both base-leg rows are unexpired in metadata, yet must
      // never black out every USDC- or SOL-paired pool.
      const future = String(Date.now() + 3_600_000);
      yield* db.setMetadata(`token_block:${USDC_MINT}`, future);
      yield* db.setMetadata(`token_rug_block:${SOL_MINT}`, future);
      // Negative control: an unexpired block on a genuine non-base leg MUST block.
      yield* db.setMetadata(`token_block:${TOKEN_A}`, future);
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return decisions;
    });

    // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
    const decisions = await provideLayer(test, layer as never);

    const usdcEnters = decisions.filter(
      (d) => d.poolAddress === usdcLegPool && d.action === "ENTER",
    );
    expect(usdcEnters.length).toBeGreaterThan(0);
    for (const d of usdcEnters) {
      expect(d.reasoning).not.toContain(`token ${USDC_MINT} under`);
    }

    const solEnters = decisions.filter((d) => d.poolAddress === solLegPool && d.action === "ENTER");
    expect(solEnters.length).toBeGreaterThan(0);
    for (const d of solEnters) {
      expect(d.reasoning).not.toContain(`token ${SOL_MINT} under`);
    }

    const nonBaseBlocked = decisions.find(
      (d) =>
        d.poolAddress === nonBasePool &&
        d.action === "ENTER" &&
        d.reasoning.includes(`[token-block] token ${TOKEN_A}`),
    );
    expect(nonBaseBlocked, "non-base TOKEN_A block row must still reject ENTER").toBeDefined();
    expect(nonBaseBlocked!.executed).toBe(false);
  }, 20_000);
});

// ─── Auto-learning dev-blocklist on a confirmed rug (Wave B) ────────────────
// A confirmed rug arms token_rug_block for the drained token AND, when
// DEV_BLOCKLIST_AUTO_LEARN_ENABLED=true, quarantines the rugged leg's on-chain
// mint authority (deployer fallback). A different pool from the same deployer
// is then refused at ENTER. The gate is ENTER-only: the same cycle's EXIT runs
// untouched, and a manual allowlist entry wins over every learned row.

const DEV_BLOCKLIST_DAY_MS = 86_400_000;
const DEV_BLOCKLIST_DEPLOYER = "RugDeployer111111111111111111111111111111";
const DEV_BLOCKLIST_SIBLING_POOL = "DeployerSiblingPool1111111111111111111111";

function makeDevBlocklistAdapter(overrides: Partial<AdapterApi> = {}): AdapterApi {
  return makeProgramAdapter(
    new Map([
      ...makeRugPools(),
      [
        DEV_BLOCKLIST_SIBLING_POOL,
        makePool({
          address: DEV_BLOCKLIST_SIBLING_POOL,
          tokenX: TOKEN_C,
          tokenY: TOKEN_D,
          tokenXSymbol: "TOK_C",
          tokenYSymbol: "TOK_D",
        }),
      ],
    ]),
    {
      // The rug leg AND the sibling's X leg share one deployer; the sibling
      // token is NOT rug-blocked, so only the learned deployer quarantine can
      // reject it.
      getMintAuthorities: (mint: string) =>
        Effect.succeed({
          mintAuthority: mint === RUG_TOKEN || mint === TOKEN_C ? DEV_BLOCKLIST_DEPLOYER : null,
          freezeAuthority: null,
        }),
      ...overrides,
    },
  );
}

function makeDevBlocklistDatapi(): MeteoraDatapiApi {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === RUG_POOL
          ? makeDatapiStats({
              address: addr,
              tvlUsd: 60_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
            })
          : addr === RUG_SHARED_POOL ||
              addr === RUG_BASE_POOL ||
              addr === DEV_BLOCKLIST_SIBLING_POOL
            ? makeDatapiStats({ address: addr })
            : null,
      ),
  };
}

describe("auto-learning dev-blocklist on a confirmed rug (Wave B)", () => {
  it("learns the mint-authority deployer on a live rug EXIT and rejects a sibling pool at ENTER", async () => {
    const layer = makeProgramLayer({
      adapter: makeDevBlocklistAdapter({
        exitPosition: () => Effect.succeed({ txSignature: "mock-tx", withdrawnUsd: 50 }),
      }),
      datapi: makeDevBlocklistDatapi(),
      configOverrides: {
        paperTrading: false,
        watchlistPools: [RUG_POOL, DEV_BLOCKLIST_SIBLING_POOL],
        tvlDropExitPct: 0.3,
        stablecoinMints: new Set([RUG_BASE]),
        devBlocklistAutoLearnEnabled: true,
        devBlocklistTtlMs: 7 * DEV_BLOCKLIST_DAY_MS,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* seedRugExit(db);
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const cycle1 = yield* audit.getRecentDecisions(200);
      const learnedRaw = yield* db
        .getMetadata(`dev_blocklist:deployer:${DEV_BLOCKLIST_DEPLOYER}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      // Cycle 2 has no position; the sibling pool must now be refused by the
      // learned deployer quarantine (its token is not rug-blocked).
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const cycle2 = yield* audit.getRecentDecisions(200);
      return { cycle1, cycle2, learnedRaw };
    });

    // SAFETY: This test intentionally supplies an impossible error channel to exercise the failure branch; production control flow cannot reach it.
    const r = await provideLayer(test, layer as never);

    const rugExit = r.cycle1.find((d) => d.poolAddress === RUG_POOL && d.action === "EXIT");
    expect(rugExit, "the confirmed-rug EXIT must run").toBeDefined();
    expect(rugExit!.executed, "EXIT is never gated by the dev-blocklist").toBe(true);
    expect(
      r.learnedRaw,
      "confirmed rug must quarantine the mint-authority deployer",
    ).not.toBeNull();
    const expiry = Number(r.learnedRaw);
    expect(expiry).toBeGreaterThan(Date.now());

    const siblingRejection = r.cycle2.find(
      (d) =>
        d.poolAddress === DEV_BLOCKLIST_SIBLING_POOL && d.reasoning.includes("[dev-blocklist]"),
    );
    expect(siblingRejection, "sibling deployer must be refused").toBeDefined();
    expect(siblingRejection!.action).toBe("HOLD");
    expect(siblingRejection!.executed).toBe(false);
  }, 30_000);

  it("manual allowlist exempts the deployer and default-off leaves the row inert", async () => {
    const quarantinedUntil = Date.now() + 7 * DEV_BLOCKLIST_DAY_MS;

    const allowlisted = makeProgramLayer({
      adapter: makeDevBlocklistAdapter(),
      datapi: makeDevBlocklistDatapi(),
      configOverrides: {
        paperTrading: true,
        watchlistPools: [DEV_BLOCKLIST_SIBLING_POOL],
        stablecoinMints: new Set([RUG_BASE]),
        devBlocklistAutoLearnEnabled: true,
        devBlocklistTtlMs: 7 * DEV_BLOCKLIST_DAY_MS,
        devBlocklistAllowlist: new Set([DEV_BLOCKLIST_DEPLOYER]),
      },
    });
    const defaultOff = makeProgramLayer({
      adapter: makeDevBlocklistAdapter(),
      datapi: makeDevBlocklistDatapi(),
      configOverrides: {
        paperTrading: true,
        watchlistPools: [DEV_BLOCKLIST_SIBLING_POOL],
        stablecoinMints: new Set([RUG_BASE]),
        devBlocklistAutoLearnEnabled: false,
      },
    });

    const run = (layer: ReturnType<typeof makeProgramLayer>) =>
      provideLayer(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.setMetadata(
            `dev_blocklist:deployer:${DEV_BLOCKLIST_DEPLOYER}`,
            String(quarantinedUntil),
          );
          yield* runProgramCycle(program, { fallbackMs: 2_500 });
          const audit = yield* AuditService;
          return yield* audit.getRecentDecisions(200);
        }),
        // SAFETY: the test layer supplies every service the program cycle
        // requires; the cast only erases this helper's generic layer parameter.
        layer as never,
      );

    const allowlistedDecisions = await run(allowlisted);
    const defaultOffDecisions = await run(defaultOff);
    for (const decisions of [allowlistedDecisions, defaultOffDecisions]) {
      expect(
        decisions.some(
          (d) =>
            d.poolAddress === DEV_BLOCKLIST_SIBLING_POOL && d.reasoning.includes("[dev-blocklist]"),
        ),
        "the learned row must never block while allowlisted or default-off",
      ).toBe(false);
    }
  }, 30_000);
});
