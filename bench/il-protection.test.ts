import { describe, it, expect } from "vitest";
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
import {
  AdapterService,
  BlacklistService,
  AuditService,
  ScreenerService,
  DbService,
  RevenueConfigService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  AlertService,
  type AdapterApi,
  type MeteoraDatapiApi,
  type MeteoraPoolStats,
  type EngineAlert,
} from "../engine/services.js";
import {
  defaultAppConfig,
  makePool,
  makeBinArray,
  makePosition,
  asOwner,
  runProgramCycle,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";
import { createReplayCooldowns, resolveReplayCooldownConfig } from "../ops/backtest/cooldowns.js";

// ─── Task 3: IL protection (ENTER fee/IL floor + IL-dominance fast EXIT) ─────

type MintAuthorities = { mintAuthority: string | null; freezeAuthority: string | null };
const NO_AUTHORITIES: MintAuthorities = { mintAuthority: null, freezeAuthority: null };

function makeAdapter(
  pools: Record<string, ReturnType<typeof makePool>>,
  overrides: Partial<AdapterApi> = {},
): AdapterApi {
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return {
    hasWallet: () => false,
    getWalletAddress: () => null,
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getNativeSolBalance: () => Effect.succeed(0n),
    getPoolState: (addr: string) => {
      const pool = pools[addr];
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
    getMintAuthorities: () => Effect.succeed(NO_AUTHORITIES),
    ...overrides,
  } as AdapterApi;
}

function makeTestLayer(opts: {
  adapter: AdapterApi;
  datapi?: MeteoraDatapiApi;
  configOverrides?: Partial<AppConfig>;
  alertCapture?: EngineAlert[];
}) {
  const config = defaultAppConfig({
    scanIntervalMs: 3_600_000,
    paperTrading: true,
    agentHttpPort: 0,
    ...opts.configOverrides,
  });
  const dbLayer = DbLive(":memory:");
  const capture = opts.alertCapture;
  return Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, opts.adapter),
    StrategyLive,
    Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      stopLossPct: 0.15,
      maxPerPoolAllocationPct: 0.4,
      maxPositionsPerPool: 2,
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
    AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(EntryPrepService, { prepareEntryTokens: () => Effect.succeed(undefined) }),
    Layer.succeed(MeteoraDatapiService, opts.datapi ?? { getPoolData: () => Effect.succeed(null) }),
    Layer.succeed(GeckoTerminalService, { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(AlertService, {
      sendAlert: capture
        ? (alert) =>
            Effect.sync(() => {
              capture.push(alert);
            })
        : () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

type DecisionRow = {
  poolAddress: string;
  action: string;
  reasoning: string;
  confidence: number;
  executed: boolean;
  riskResult: { approved: boolean; reason: string };
};

// Runs a single cycle after seeding positions via DbService inside the effect.
function runWithSeed(
  layer: ReturnType<typeof makeTestLayer>,
  positions: ReadonlyArray<ReturnType<typeof makePosition>>,
) {
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    for (const pos of positions) {
      yield* db.savePosition(pos);
    }
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  );
}

const POOL = "PoolIlProt11111111111111111111111111111111111";

// A minimal Data API stats payload so the pool is enriched to a MEASURED source
// (feeIlRatioKnown=true). The [fee-il-gate] now only acts on measured fees, so a
// gate test must supply real datapi stats rather than relying on heuristic fees.
function makeDatapiStats(overrides: Partial<MeteoraPoolStats> = {}): MeteoraPoolStats {
  return {
    address: POOL,
    name: "SOL-USDC",
    tvlUsd: 100_000,
    volume24hUsd: 2_000,
    fees24hUsd: 1,
    apr: 0.004,
    apy: 0.004,
    currentPrice: 150,
    feeTvlRatio24h: 0.001,
    feeTvlRatio12h: 0.001,
    feeTvlRatio4h: null,
    feeTvlRatio2h: null,
    feeTvlRatio1h: 0.001,
    feeTvlRatio30m: null,
    dynamicFeePct: null,
    baseFeePct: 0.2,
    hasFarm: null,
    farmApr: null,
    farmApy: null,
    isBlacklisted: false,
    tokenXFreezeAuthorityDisabled: true,
    tokenYFreezeAuthorityDisabled: true,
    tokenXVerified: true,
    tokenYVerified: true,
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

describe("IL protection — ENTER fee/IL floor gate (Task 3a)", () => {
  it("rejects ENTER when feeIlRatio < minFeeIlRatio and ilProtectionEnabled", async () => {
    // datapi fees24hUsd = 1 → fee/IL ratio ≈ 0.4-0.8 (< default minFeeIlRatio
    // 1.2). Datapi makes it a measured source so feeIlRatioKnown=true and the
    // [fee-il-gate] acts on the real (low) fee/IL.
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, fees24hUsd: 1 }) }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: { watchlistPools: [POOL], ilProtectionEnabled: true },
    });

    const decisions = await runWithSeed(layer, []);
    const gateRejects = decisions.filter(
      (d) =>
        d.poolAddress === POOL && d.action === "ENTER" && d.reasoning.includes("[fee-il-gate]"),
    );
    expect(
      gateRejects,
      `expected a [fee-il-gate] ENTER rejection, got: ${stringifySafe(decisions.map((d) => `${d.action}:${d.reasoning}`))}`,
    ).toHaveLength(1);
    expect(gateRejects[0]!.riskResult.approved).toBe(false);
  }, 15_000);

  it("does NOT block ENTER via fee-il-gate when ilProtectionEnabled is false (default pin)", async () => {
    // Same low-fee pool on a MEASURED source (datapi → feeIlRatioKnown=true) so
    // the ONLY thing silencing the gate is ilProtectionEnabled=false — isolating
    // that dimension from the known-flag skip.
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, fees24hUsd: 1 }) }),
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats()) },
      configOverrides: { watchlistPools: [POOL] },
    });

    const decisions = await runWithSeed(layer, []);
    const gateRejects = decisions.filter(
      (d) =>
        d.poolAddress === POOL && d.action === "ENTER" && d.reasoning.includes("[fee-il-gate]"),
    );
    expect(
      gateRejects,
      `fee-il-gate fired while ilProtectionEnabled absent: ${stringifySafe(gateRejects)}`,
    ).toHaveLength(0);
  }, 15_000);
});

describe("IL protection — IL-dominance fast EXIT (Task 3b)", () => {
  // Pool price doubled since entry (100 → 200); the OOR position's REAL
  // on-chain mark (mock getPositionValueUsd → 500, the collapsed single-sided
  // holdings of an out-of-range position) sits far below the HODL benchmark,
  // so IL dominates fees.
  function ilPool() {
    return makePool({ address: POOL, currentPrice: 200, activeBinId: 5000 });
  }

  // A LIVE position (positionPubKey set) so the value loop takes the real
  // on-chain mark: 500 (mocked) vs HODL 500*(200/100)+500 = 1500; IL = 1000,
  // which is > 10 fees × 2 and > $5 floor → IL-dominance EXIT.
  function ilDominantPosition() {
    return {
      ...makePosition({
        poolAddress: POOL,
        positionId: "il-pos-live",
        positionPubKey: "il-pos-live",
        depositedUsd: 1000,
        currentValueUsd: 1000,
        entryPriceUsd: 100,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        cumulativeFeesClaimedUsd: 10,
      }),
      lowerBinId: 4900,
      upperBinId: 4950,
      outOfRangeSince: Date.now() - 60_000,
    };
  }

  it("exits an IL-dominant out-of-range position with positionId and IL reasoning", async () => {
    const position = ilDominantPosition();
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: ilPool() },
        { getPositionValueUsd: () => Effect.succeed(500) },
      ),
      configOverrides: { watchlistPools: [POOL], ilProtectionEnabled: true },
    });

    const decisions = await runWithSeed(layer, [position]);
    const ilExits = decisions.filter(
      (d) =>
        d.poolAddress === POOL && d.action === "EXIT" && d.reasoning.includes("[il-dominance]"),
    );
    expect(
      ilExits,
      `expected an IL-dominance EXIT, got: ${stringifySafe(decisions.map((d) => `${d.action}:${d.reasoning}`))}`,
    ).toHaveLength(1);
    const exit = ilExits[0]!;
    expect(exit.confidence).toBe(1);
    expect(String(exit.reasoning)).toContain("IL");
  }, 15_000);

  it("arms the escalating OOR pool cooldown after an IL-dominance EXIT", async () => {
    const OOR_COOLDOWN_MS = 4 * 60 * 60 * 1000;
    const MIN_REENTRY_COOLDOWN_MS = 60 * 60 * 1000;
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: ilPool() },
        { getPositionValueUsd: () => Effect.succeed(500) },
      ),
      configOverrides: {
        watchlistPools: [POOL],
        ilProtectionEnabled: true,
        oorCooldownMs: OOR_COOLDOWN_MS,
        minReentryCooldownMs: MIN_REENTRY_COOLDOWN_MS,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition({
        ...ilDominantPosition(),
        positionId: "il-pos-paper",
        positionPubKey: null,
        valuationAnchorPriceUsd: 100,
        valuationAnchorBinId: 4950,
        valuationAnchorValueUsd: 1000,
      });
      const armedAt = Date.now();
      yield* runProgramCycle(program, { fallbackMs: 5_000 });
      const cooldown = yield* db
        .getPoolCooldown(POOL)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { cooldown, armedAt };
    });
    const { cooldown, armedAt } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            cooldown: {
              cooldownUntil: number;
              reason: string;
              consecutiveOorExits: number;
            } | null;
            armedAt: number;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(cooldown, "an IL-dominance exit must arm a pool cooldown").not.toBeNull();
    expect(cooldown?.reason).toBe("OOR exit (#1)");
    expect(cooldown?.consecutiveOorExits).toBe(1);
    const horizonMs = (cooldown?.cooldownUntil ?? 0) - armedAt;
    // The OOR duration governs, not the shorter generic churn throttle.
    expect(horizonMs).toBeGreaterThan(MIN_REENTRY_COOLDOWN_MS);
    expect(horizonMs).toBeLessThanOrEqual(OOR_COOLDOWN_MS + 5_000);
  }, 15_000);

  it("floors an IL-dominance cooldown at MIN_REENTRY_COOLDOWN_MS and escalates in parity with replay", async () => {
    const OOR_COOLDOWN_MS = 60 * 60 * 1000;
    const REPEAT_OOR_COOLDOWN_MS = 6 * 60 * 60 * 1000;
    const MIN_REENTRY_COOLDOWN_MS = 2 * 60 * 60 * 1000;
    const MAX_OOR_COOLDOWN_EXITS = 2;
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: ilPool() },
        { getPositionValueUsd: () => Effect.succeed(500) },
      ),
      configOverrides: {
        watchlistPools: [POOL],
        ilProtectionEnabled: true,
        oorCooldownMs: OOR_COOLDOWN_MS,
        repeatOorCooldownMs: REPEAT_OOR_COOLDOWN_MS,
        maxOorCooldownExits: MAX_OOR_COOLDOWN_EXITS,
        minReentryCooldownMs: MIN_REENTRY_COOLDOWN_MS,
      },
    });
    const replay = createReplayCooldowns(
      resolveReplayCooldownConfig({
        oorCooldownMs: OOR_COOLDOWN_MS,
        repeatOorCooldownMs: REPEAT_OOR_COOLDOWN_MS,
        maxOorCooldownExits: MAX_OOR_COOLDOWN_EXITS,
        minReentryCooldownMs: MIN_REENTRY_COOLDOWN_MS,
      }),
    );
    replay.arm("il-dominance", 0, -1);
    const replayFirstMs = replay.blockedUntil();
    // 1h OOR base is shorter than the 2h churn floor: replay arms the floor.
    expect(replayFirstMs).toBe(MIN_REENTRY_COOLDOWN_MS);
    const replaySecondAt = 24 * 60 * 60 * 1000;
    replay.arm("il-dominance", replaySecondAt, -1);
    const replaySecondMs = replay.blockedUntil() - replaySecondAt;
    expect(replaySecondMs).toBe(REPEAT_OOR_COOLDOWN_MS);

    const paperPosition = (positionId: string) => ({
      ...ilDominantPosition(),
      positionId,
      positionPubKey: null,
      valuationAnchorPriceUsd: 100,
      valuationAnchorBinId: 4950,
      valuationAnchorValueUsd: 1000,
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(paperPosition("il-floor-1"));
      const firstArmedAt = Date.now();
      yield* runProgramCycle(program, { fallbackMs: 5_000 });
      const first = yield* db.getPoolCooldown(POOL).pipe(Effect.catch(() => Effect.succeed(null)));
      yield* db.savePosition(paperPosition("il-floor-2"));
      const secondArmedAt = Date.now();
      yield* runProgramCycle(program, { fallbackMs: 5_000 });
      const second = yield* db.getPoolCooldown(POOL).pipe(Effect.catch(() => Effect.succeed(null)));
      return { first, firstArmedAt, second, secondArmedAt };
    });
    const { first, firstArmedAt, second, secondArmedAt } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            first: {
              cooldownUntil: number;
              reason: string;
              consecutiveOorExits: number;
            } | null;
            firstArmedAt: number;
            second: {
              cooldownUntil: number;
              reason: string;
              consecutiveOorExits: number;
            } | null;
            secondArmedAt: number;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(first, "the first IL-dominance exit must arm a pool cooldown").not.toBeNull();
    expect(first?.reason).toBe("OOR exit (#1)");
    expect(first?.consecutiveOorExits).toBe(1);
    const firstHorizonMs = (first?.cooldownUntil ?? 0) - firstArmedAt;
    // Live must floor the 1h OOR base at the 2h MIN_REENTRY_COOLDOWN_MS floor,
    // matching replay instead of shortening the pre-fix 2h churn throttle.
    expect(firstHorizonMs).toBeGreaterThanOrEqual(replayFirstMs);
    expect(firstHorizonMs).toBeLessThanOrEqual(replayFirstMs + 5_000);

    expect(second, "the second IL-dominance exit must arm a pool cooldown").not.toBeNull();
    expect(second?.reason).toBe("OOR exit (#2)");
    expect(second?.consecutiveOorExits).toBe(2);
    const secondHorizonMs = (second?.cooldownUntil ?? 0) - secondArmedAt;
    // Second exit reaches MAX_OOR_COOLDOWN_EXITS=2 and escalates to the 6h repeat.
    expect(secondHorizonMs).toBeGreaterThanOrEqual(replaySecondMs);
    expect(secondHorizonMs).toBeLessThanOrEqual(replaySecondMs + 5_000);
  }, 30_000);

  it("skips the IL exit when entry legs are NULL (fail-open, pre-v16 rows)", async () => {
    // OOR like the positive case but with NULL entry legs (pre-v16 row) → the
    // HODL benchmark is uncomputable, so the IL exit must skip (fail-open).
    const position = {
      ...makePosition({
        poolAddress: POOL,
        depositedUsd: 1000,
        currentValueUsd: 1000,
        cumulativeFeesClaimedUsd: 10,
      }),
      lowerBinId: 4900,
      upperBinId: 4950,
      outOfRangeSince: Date.now() - 60_000,
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: ilPool() }),
      configOverrides: { watchlistPools: [POOL], ilProtectionEnabled: true },
    });

    const decisions = await runWithSeed(layer, [position]);
    const ilExits = decisions.filter(
      (d) =>
        d.poolAddress === POOL && d.action === "EXIT" && d.reasoning.includes("[il-dominance]"),
    );
    expect(
      ilExits,
      `IL-dominance EXIT fired on NULL entry legs: ${stringifySafe(ilExits)}`,
    ).toHaveLength(0);
  }, 15_000);

  it("skips the IL exit for an in-range position (outOfRangeSince null)", async () => {
    // In range: active bin 5000 inside the default [4980, 5020] → heuristic
    // value stays high (no trailing stop) and outOfRangeSince stays null (OOR
    // tracking does not set it for an in-range position) → the IL-dominance
    // pre-check requires outOfRangeSince !== null, so it skips despite large IL.
    const position = makePosition({
      poolAddress: POOL,
      depositedUsd: 1000,
      currentValueUsd: 1000,
      entryPriceUsd: 100,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      cumulativeFeesClaimedUsd: 10,
    });
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: ilPool() }),
      configOverrides: { watchlistPools: [POOL], ilProtectionEnabled: true },
    });

    const decisions = await runWithSeed(layer, [position]);
    const ilExits = decisions.filter(
      (d) =>
        d.poolAddress === POOL && d.action === "EXIT" && d.reasoning.includes("[il-dominance]"),
    );
    expect(
      ilExits,
      `IL-dominance EXIT fired on an in-range position: ${stringifySafe(ilExits)}`,
    ).toHaveLength(0);
  }, 15_000);

  it("fires the il_dominance alert with positionId, severity critical and IL data", async () => {
    const position = ilDominantPosition();
    const capturedAlerts: EngineAlert[] = [];
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: ilPool() },
        { getPositionValueUsd: () => Effect.succeed(500) },
      ),
      configOverrides: { watchlistPools: [POOL], ilProtectionEnabled: true },
      alertCapture: capturedAlerts,
    });

    await runWithSeed(layer, [position]);
    const ilAlerts = capturedAlerts.filter((a) => a.type === "il_dominance");
    expect(
      ilAlerts,
      `expected an il_dominance alert, captured: ${stringifySafe(capturedAlerts.map((a) => a.type))}`,
    ).toHaveLength(1);
    const alert = ilAlerts[0]!;
    expect(alert.severity).toBe("critical");
    expect(alert.positionId).toBe(position.positionId);
    expect(alert.poolAddress).toBe(POOL);
    const data = asOwner<{ ilUsd?: number; hodlValueUsd?: number; feesClaimedUsd?: number }>(
      alert.data ?? {},
    );
    expect(data.ilUsd).toBeTypeOf("number");
    expect(data.ilUsd!).toBeGreaterThan(0);
    expect(data.hodlValueUsd).toBeTypeOf("number");
    expect(data.feesClaimedUsd).toBeTypeOf("number");
  }, 15_000);
});
