import { describe, it, expect } from "vitest";
import { Effect, Layer } from "effect";
import { program } from "../engine/program.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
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
  type DbApi,
  type DecisionRecord,
  type EntryPrepApi,
  type MeteoraDatapiApi,
} from "../engine/services.js";
import { EntryPrepError } from "../engine/errors.js";
import type { SafetyPauseRecord } from "../engine/types.js";
import {
  defaultAppConfig,
  makeAdapter,
  makeBinArray,
  makeDatapiStats,
  makePool,
  makePosition,
  asOwner,
  runProgramCycle,
  type RunProgramCycleOptions,
} from "./helpers.js";

// Deep E2E for three live money paths whose program-loop coverage was missing
// or paper-only:
// 1. Atomic rebalance through the full scan loop (pre-claim booking, deposited
//    continuity, failure → next-cycle retry) — adapter-level and executeLive
//    unit coverage exists in atomic-rebalance.test.ts, but the loop-level
//    accounting with a positive pre-claim was never asserted against DbLive.
// 2. The issue-#170 batch wallet-reserve gate in SOL-funded (canary) mode:
//    capacity-limited ENTER skips must be audited, must not arm the
//    entry-failure backoff, and must not count toward the execution-failure
//    safety pause; the pool re-qualifies once free SOL returns.
// 3. Idle-redeploy LIVE dispatch through executeLive/adapter.enterPosition
//    (idle-redeploy.test.ts covers paper success, shadow no-send, and the
//    live backoff guard — never a successful live redeploy entry).

type PositionEventRow = Effect.Success<ReturnType<DbApi["getPositionEvents"]>>[number];

interface CycleOutcome {
  readonly decisions: ReadonlyArray<DecisionRecord>;
  readonly positions: ReadonlyArray<PositionRecord>;
  readonly events: ReadonlyArray<PositionEventRow>;
  readonly safetyPause: SafetyPauseRecord | null;
}

function makeLiveAdapter(
  pools: Record<string, ReturnType<typeof makePool>>,
  overrides: Partial<AdapterApi> = {},
): AdapterApi {
  return makeAdapter(pools, {
    hasWallet: () => true,
    getWalletAddress: () => "WalletDeepE2E11111111111111111111111111111",
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getWalletHoldings: () => Effect.succeed(new Map()),
    getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
    getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150 }),
    ...overrides,
  });
}

function makeLiveLayer(opts: {
  adapter: AdapterApi;
  configOverrides?: Partial<AppConfig>;
  datapi?: MeteoraDatapiApi;
  entryPrep?: EntryPrepApi;
  stopLossPct?: number;
}) {
  const config = defaultAppConfig({
    scanIntervalMs: 3_600_000,
    paperTrading: false,
    agentHttpPort: 0,
    autoUpdate: false,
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
      stopLossPct: opts.stopLossPct ?? config.stopLossPct,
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
    AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(
      EntryPrepService,
      opts.entryPrep ?? { prepareEntryTokens: () => Effect.succeed(undefined) },
    ),
    Layer.succeed(MeteoraDatapiService, opts.datapi ?? { getPoolData: () => Effect.succeed(null) }),
    Layer.succeed(GeckoTerminalService, { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

function runProgramWindow(
  layer: ReturnType<typeof makeLiveLayer>,
  opts: {
    readonly poolAddress: string;
    readonly windowMs: number;
    readonly seed?: (db: DbApi) => Effect.Effect<void, Error>;
    readonly safetyPauseWallet?: string;
    readonly cycles?: number;
    readonly until?: () => boolean;
  },
): Promise<CycleOutcome> {
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (opts.seed) yield* opts.seed(db);
    let cycleOptions: RunProgramCycleOptions = { fallbackMs: opts.windowMs };
    if (opts.cycles !== undefined) cycleOptions = { ...cycleOptions, cycles: opts.cycles };
    if (opts.until !== undefined) cycleOptions = { ...cycleOptions, until: opts.until };
    yield* runProgramCycle(program, cycleOptions);
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(300);
    const positions = yield* db.getAllPositions();
    const events = yield* db.getPositionEvents(opts.poolAddress);
    const safetyPause = opts.safetyPauseWallet
      ? yield* db.getSafetyPause(opts.safetyPauseWallet, "primary")
      : null;
    return { decisions, positions, events, safetyPause };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<CycleOutcome, Error, never>>(Effect.provide(test, layer)),
  );
}

// ─── 1. Atomic rebalance (full loop) ─────────────────────────────────────────

const REBALANCE_POOL = "PoolDeepRebal11111111111111111111111111";
const REBALANCE_POS = "PosDeepRebal1111111111111111111111111111";
const SEED_FEES_USD = 7;
const CLAIM_NET_FEES_USD = 25;

function seedOorPosition(): PositionRecord {
  return {
    ...makePosition({
      poolAddress: REBALANCE_POOL,
      positionId: REBALANCE_POS,
      positionPubKey: REBALANCE_POS,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      cumulativeFeesClaimedUsd: SEED_FEES_USD,
      entryPriceUsd: 150,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
    }),
    lowerBinId: 4900,
    upperBinId: 4920,
  };
}

const rebalanceGateConfig: Partial<AppConfig> = {
  watchlistPools: [REBALANCE_POOL],
  minRebalanceIntervalMs: 0,
  oorRecoveryHoldThreshold: 1.1,
  oorRecoveryForceRebalanceThreshold: -1,
  rebalanceGasCostSol: 0.000001,
  minRebalanceNetBenefitUsd: 10,
  trailingStopPct: 0.6,
};

interface RebalanceCall {
  readonly poolAddress: string;
  readonly positionPubKey: string;
  readonly newLowerBinId: number;
  readonly newUpperBinId: number;
  readonly topUp: { amountXAtomic: bigint; amountYAtomic: bigint } | undefined;
}

interface RebalanceRecord {
  readonly simCalls: RebalanceCall[];
  readonly rebalanceCalls: RebalanceCall[];
  readonly failFirstAttempt: boolean;
}

function makeRebalanceRecord(failFirstAttempt: boolean): RebalanceRecord {
  return { simCalls: [], rebalanceCalls: [], failFirstAttempt };
}

function makeRebalanceAdapter(record: RebalanceRecord): AdapterApi {
  let attempts = 0;
  // The mocked chain range follows successful rebalances, so next-cycle
  // reconcile sees the reshaped position exactly as the SDK would report it.
  let chainLowerBinId = 4900;
  let chainUpperBinId = 4920;
  const onChainPosition = () => ({
    poolAddress: REBALANCE_POOL,
    positionPubKey: REBALANCE_POS,
    lowerBinId: chainLowerBinId,
    upperBinId: chainUpperBinId,
  });
  return makeLiveAdapter(
    {
      [REBALANCE_POOL]: makePool({
        address: REBALANCE_POOL,
        activeBinId: 5000,
        fees24hUsd: 2_000,
      }),
    },
    {
      getBinArray: () => Effect.succeed(makeBinArray()),
      getPositions: () => Effect.succeed([{ id: REBALANCE_POS }]),
      getAllWalletPositions: () => Effect.sync(() => [onChainPosition()]),
      simulateRebalance: (poolAddress, positionPubKey, newLowerBinId, newUpperBinId) =>
        Effect.sync(() => {
          record.simCalls.push({
            poolAddress,
            positionPubKey,
            newLowerBinId,
            newUpperBinId,
            topUp: undefined,
          });
          return {
            estimatedFeesUsd: 50,
            estimatedCostUsd: 5,
            netBenefitUsd: 45,
            source: "sdk-simulation" as const,
          };
        }),
      rebalancePosition: (poolAddress, positionPubKey, newLowerBinId, newUpperBinId, topUp) =>
        Effect.suspend(() => {
          record.rebalanceCalls.push({
            poolAddress,
            positionPubKey,
            newLowerBinId,
            newUpperBinId,
            topUp,
          });
          attempts += 1;
          if (record.failFirstAttempt && attempts === 1) {
            return Effect.fail(new Error("atomic simulation reverted"));
          }
          chainLowerBinId = newLowerBinId;
          chainUpperBinId = newUpperBinId;
          return Effect.succeed({
            positionPubKey: REBALANCE_POS,
            txSignatures: ["tx-atomic-deep"],
          });
        }),
      claimFees: () =>
        Effect.succeed({
          txSignature: "tx-claim-deep",
          feeX: 0,
          feeY: 25_000_000,
          platformFeeX: 0,
          platformFeeY: 0,
          netFeeX: 0,
          netFeeY: 25_000_000,
          netFeesUsd: CLAIM_NET_FEES_USD,
        }),
    },
  );
}

describe("atomic rebalance — full program loop (live)", () => {
  it("preserves identity and deposited basis; books the pre-claim exactly once", async () => {
    const record = makeRebalanceRecord(false);
    const layer = makeLiveLayer({
      adapter: makeRebalanceAdapter(record),
      configOverrides: rebalanceGateConfig,
      stopLossPct: 0.6,
    });

    const outcome = await runProgramWindow(layer, {
      poolAddress: REBALANCE_POOL,
      windowMs: 2_500,
      seed: (db) => db.savePosition(seedOorPosition()),
    });

    expect(record.simCalls.length).toBeGreaterThan(0);
    expect(record.rebalanceCalls).toHaveLength(1);
    const call = record.rebalanceCalls[0]!;
    expect(call.poolAddress).toBe(REBALANCE_POOL);
    expect(call.positionPubKey).toBe(REBALANCE_POS);
    expect(call.newLowerBinId).toBe(record.simCalls[0]!.newLowerBinId);
    expect(call.newUpperBinId).toBe(record.simCalls[0]!.newUpperBinId);
    // A plain re-range carries no fresh capital: no topUp is offered to the SDK.
    expect(call.topUp).toBeUndefined();

    const executed = outcome.decisions.filter(
      (d) => d.poolAddress === REBALANCE_POOL && d.action === "REBALANCE" && d.executed,
    );
    expect(executed).toHaveLength(1);
    expect(executed[0]!.positionId).toBe(REBALANCE_POS);
    expect(executed[0]!.paperTrading).toBe(false);

    expect(outcome.positions).toHaveLength(1);
    const pos = outcome.positions[0]!;
    expect(pos.positionId).toBe(REBALANCE_POS);
    expect(pos.positionPubKey).toBe(REBALANCE_POS);
    expect(pos.lowerBinId).toBe(call.newLowerBinId);
    expect(pos.upperBinId).toBe(call.newUpperBinId);
    // Deposited basis moves ONLY by a rebalance topUp (none here) — the
    // just-claimed fees are claimed to the wallet, not redeposited.
    expect(pos.depositedUsd).toBe(1_000);
    expect(pos.entryPriceUsd).toBe(150);
    expect(pos.entryAmountXUsd).toBe(500);
    expect(pos.entryAmountYUsd).toBe(500);
    // Cumulative fees grow by the single pre-rebalance claim and nothing else:
    // the REBALANCE itself books no fees.
    expect(pos.cumulativeFeesClaimedUsd).toBeCloseTo(SEED_FEES_USD + CLAIM_NET_FEES_USD, 8);

    const claimEvents = outcome.events.filter((e) => e.event === "CLAIM");
    expect(claimEvents).toHaveLength(1);
    expect(claimEvents[0]!.feesUsd).toBeCloseTo(CLAIM_NET_FEES_USD, 8);
    expect(claimEvents[0]!.positionId).toBe(REBALANCE_POS);
    const rebalanceEvents = outcome.events.filter((e) => e.event === "REBALANCE");
    expect(rebalanceEvents).toHaveLength(1);
    expect(rebalanceEvents[0]!.positionPubKey).toBe(REBALANCE_POS);
    expect(rebalanceEvents[0]!.positionId).toBe(REBALANCE_POS);
    expect(rebalanceEvents[0]!.feesUsd).toBeNull();
    expect(rebalanceEvents[0]!.metadata).toContain("tx-atomic-deep");
  }, 20_000);

  it("failed atomic rebalance leaves the row intact and retries next cycle (no dup rows)", async () => {
    const record = makeRebalanceRecord(true);
    const layer = makeLiveLayer({
      adapter: makeRebalanceAdapter(record),
      configOverrides: { ...rebalanceGateConfig, scanIntervalMs: 400 },
      stopLossPct: 0.6,
    });

    const outcome = await runProgramWindow(layer, {
      poolAddress: REBALANCE_POOL,
      windowMs: 5_000,
      cycles: 2,
      seed: (db) => db.savePosition(seedOorPosition()),
    });

    // First attempt threw; a later cycle retried and succeeded — the position
    // was neither dropped nor wedged by the failure.
    expect(record.rebalanceCalls.length).toBeGreaterThanOrEqual(2);
    expect(record.rebalanceCalls[0]!.positionPubKey).toBe(REBALANCE_POS);
    const failedDecisions = outcome.decisions.filter(
      (d) => d.poolAddress === REBALANCE_POOL && d.action === "REBALANCE" && !d.executed,
    );
    expect(failedDecisions.length).toBeGreaterThanOrEqual(1);
    const executed = outcome.decisions.filter(
      (d) => d.poolAddress === REBALANCE_POOL && d.action === "REBALANCE" && d.executed,
    );
    expect(executed).toHaveLength(1);

    // Exactly one row survives both attempts, re-keyed to the same identity
    // with the successful cycle's range and an untouched basis/entry legs.
    expect(outcome.positions).toHaveLength(1);
    const pos = outcome.positions[0]!;
    expect(pos.positionId).toBe(REBALANCE_POS);
    expect(pos.positionPubKey).toBe(REBALANCE_POS);
    expect(pos.lowerBinId).toBe(record.rebalanceCalls[1]!.newLowerBinId);
    expect(pos.upperBinId).toBe(record.rebalanceCalls[1]!.newUpperBinId);
    expect(pos.depositedUsd).toBe(1_000);
    expect(pos.entryAmountXUsd).toBe(500);
    expect(pos.entryAmountYUsd).toBe(500);

    // One REBALANCE event for the one success; each attempt claimed the
    // pending fees exactly once before reshaping.
    expect(outcome.events.filter((e) => e.event === "REBALANCE")).toHaveLength(1);
    expect(outcome.events.filter((e) => e.event === "CLAIM")).toHaveLength(2);
    expect(pos.cumulativeFeesClaimedUsd).toBeCloseTo(SEED_FEES_USD + 2 * CLAIM_NET_FEES_USD, 8);
  }, 20_000);
});

// ─── 2. Wallet-reserve gate (issue #170, SOL-funded canary) ──────────────────

const RESERVE_POOL = "PoolDeepReserve1111111111111111111111111";
const RESERVE_WALLET = "WalletDeepReserve1111111111111111111111";
const RESERVE_POS = "PosDeepReserve11111111111111111111111111";

describe("wallet-reserve gate — SOL-funded canary (live loop)", () => {
  it("skips capacity-limited ENTERs without backoff or pause, then re-qualifies when SOL returns", async () => {
    const flipAtMs = Date.now() + 2_600;
    const enterCalls: Array<{ sizeUsd: number }> = [];
    let entered = false;
    const onChainAfterEntry = [
      {
        poolAddress: RESERVE_POOL,
        positionPubKey: RESERVE_POS,
        lowerBinId: 4980,
        upperBinId: 5020,
      },
    ];
    const adapter = makeLiveAdapter(
      { [RESERVE_POOL]: makePool({ address: RESERVE_POOL }) },
      {
        getWalletAddress: () => RESERVE_WALLET,
        getBinArray: () => Effect.succeed(makeBinArray()),
        // Cycle-top budget read: below the gas reserve until the flip (free
        // SOL = 0), then 2 SOL — enough for the entry estimate at $150/SOL.
        getNativeSolBalance: () => Effect.succeed(Date.now() < flipAtMs ? 0n : 2_000_000_000n),
        getPositions: () =>
          Effect.suspend(() => Effect.succeed(entered ? [{ id: RESERVE_POS }] : [])),
        getAllWalletPositions: () =>
          Effect.suspend(() => Effect.succeed(entered ? onChainAfterEntry : [])),
        enterPosition: (_pool, _lower, _upper, positionSizeUsd) =>
          Effect.sync(() => {
            enterCalls.push({ sizeUsd: positionSizeUsd });
            entered = true;
            return {
              positionPubKey: RESERVE_POS,
              txSignature: "tx-reserve-enter",
              depositMode: "two-sided" as const,
              amountXUsd: positionSizeUsd / 2,
              amountYUsd: positionSizeUsd / 2,
              entryOverheadUsd: 2.96,
            };
          }),
      },
    );
    const layer = makeLiveLayer({
      adapter,
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ address: RESERVE_POOL })) },
      configOverrides: {
        watchlistPools: [RESERVE_POOL],
        autonomousTokenMode: "canary",
        scanIntervalMs: 400,
        maxConsecutiveExecutionFailures: 3,
      },
    });

    const outcome = await runProgramWindow(layer, {
      poolAddress: RESERVE_POOL,
      windowMs: 6_500,
      until: () => enterCalls.length >= 1,
      safetyPauseWallet: RESERVE_WALLET,
    });

    // ≥3 whole cycles hit the capacity skip: audited, risk-denied, never executed.
    const reserveSkips = outcome.decisions.filter(
      (d) =>
        d.poolAddress === RESERVE_POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[wallet-reserve]") &&
        !d.executed &&
        !d.riskResult.approved,
    );
    expect(
      reserveSkips.length,
      `expected repeated [wallet-reserve] skips: ${reserveSkips.length}`,
    ).toBeGreaterThanOrEqual(3);

    // The skip never reached the chain and never armed the entry backoff:
    // no [entry-backoff] suppression appears anywhere in the window.
    expect(outcome.decisions.some((d) => d.reasoning.includes("[entry-backoff]"))).toBe(false);

    // ≥3 capacity skips did not trip the execution_failures safety pause.
    expect(outcome.safetyPause?.resolvedAt ?? null).toBeNull();
    expect(outcome.safetyPause).toBeNull();

    // Once free SOL returned, the SAME pool re-qualified and entered live —
    // cycle-top budget refresh picked the new balance up with no restart.
    const executedEnters = outcome.decisions.filter(
      (d) => d.poolAddress === RESERVE_POOL && d.action === "ENTER" && d.executed,
    );
    expect(executedEnters.length).toBeGreaterThanOrEqual(1);
    expect(executedEnters[0]!.paperTrading).toBe(false);
    expect(enterCalls.length).toBeGreaterThanOrEqual(1);
    expect(enterCalls.every((c) => c.sizeUsd > 0)).toBe(true);

    const enteredRow = outcome.positions.find((p) => p.positionId === RESERVE_POS);
    expect(enteredRow, "the re-qualified ENTER must persist a DbLive row").toBeDefined();
    expect(enteredRow!.positionPubKey).toBe(RESERVE_POS);
    expect(enteredRow!.poolAddress).toBe(RESERVE_POOL);
    const enterEvents = outcome.events.filter((e) => e.event === "ENTER");
    expect(enterEvents.length).toBeGreaterThanOrEqual(1);
    expect(enterEvents[0]!.positionPubKey).toBe(RESERVE_POS);
  }, 25_000);

  it("fails SOL-funded ENTERs closed when no dynamic SOL price resolves (never the $150 fixture)", async () => {
    // The wallet holds 2 SOL and the config carries the $150 paper fixture
    // (bench/helpers default), but the price chain resolves NO SOL price.
    // Live entry sizing must fail closed ([wallet-reserve] skip, budget
    // unknown) — never reserve/enter at the static fixture — and no chain
    // call may be made.
    const enterCalls: Array<{ sizeUsd: number }> = [];
    const adapter = makeLiveAdapter(
      { [RESERVE_POOL]: makePool({ address: RESERVE_POOL }) },
      {
        getWalletAddress: () => RESERVE_WALLET,
        getBinArray: () => Effect.succeed(makeBinArray()),
        getNativeSolBalance: () => Effect.succeed(2_000_000_000n),
        getTokenPrices: () => Effect.succeed({}),
        enterPosition: (_pool, _lower, _upper, positionSizeUsd) =>
          Effect.sync(() => {
            enterCalls.push({ sizeUsd: positionSizeUsd });
            return {
              positionPubKey: RESERVE_POS,
              txSignature: "tx-must-not-enter",
              depositMode: "two-sided" as const,
              amountXUsd: positionSizeUsd / 2,
              amountYUsd: positionSizeUsd / 2,
              entryOverheadUsd: 0,
            };
          }),
      },
    );
    const layer = makeLiveLayer({
      adapter,
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ address: RESERVE_POOL })) },
      configOverrides: {
        watchlistPools: [RESERVE_POOL],
        autonomousTokenMode: "canary",
        scanIntervalMs: 400,
      },
    });

    const outcome = await runProgramWindow(layer, {
      poolAddress: RESERVE_POOL,
      windowMs: 3_500,
      safetyPauseWallet: RESERVE_WALLET,
    });

    const reserveSkips = outcome.decisions.filter(
      (d) =>
        d.poolAddress === RESERVE_POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[wallet-reserve]") &&
        !d.executed,
    );
    expect(
      reserveSkips.length,
      `expected fail-closed [wallet-reserve] skips: ${reserveSkips.length}`,
    ).toBeGreaterThanOrEqual(1);
    expect(enterCalls).toHaveLength(0);
    expect(outcome.positions).toHaveLength(0);
  }, 25_000);

  it("backs off an unfillable entry quote without arming the execution_failures pause", async () => {
    // Field 2026-12-18: the SOL-funded live loop retried the same Cokh3 pool
    // every cycle with `[SWAP_QUOTE_FAILED] Guaranteed output ... is below its
    // deficit`; after 3 attempts it armed the execution_failures safety pause.
    // A pre-chain funding failure must instead back the pool off (one attempt
    // then [entry-backoff] suppression) and never count as an execution error.
    const QUOTE_FAIL_POOL = "PoolDeepQuoteFail1111111111111111111111";
    const QUOTE_FAIL_WALLET = "WalletDeepQuoteFail11111111111111111111111";
    let prepCalls = 0;
    const entryPrep: EntryPrepApi = {
      prepareEntryTokens: () => {
        prepCalls++;
        return Effect.fail(
          new EntryPrepError({
            code: "SWAP_QUOTE_FAILED",
            message:
              "[SWAP_QUOTE_FAILED] Guaranteed output for SKHYhSjuRWHgikq8eRKbtBbpABgJSkd7ytQV14i9EQ3 is below its deficit",
            poolAddress: QUOTE_FAIL_POOL,
          }),
        );
      },
    };
    const adapter = makeLiveAdapter(
      { [QUOTE_FAIL_POOL]: makePool({ address: QUOTE_FAIL_POOL }) },
      { getWalletAddress: () => QUOTE_FAIL_WALLET },
    );
    const layer = makeLiveLayer({
      adapter,
      entryPrep,
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ address: QUOTE_FAIL_POOL })) },
      configOverrides: {
        watchlistPools: [QUOTE_FAIL_POOL],
        autonomousTokenMode: "canary",
        scanIntervalMs: 400,
        maxEntrySizeUsd: 20,
        maxConsecutiveExecutionFailures: 3,
        maxOpenPositions: 5,
        maxPositionsPerPool: 2,
      },
    });

    const outcome = await runProgramWindow(layer, {
      poolAddress: QUOTE_FAIL_POOL,
      windowMs: 8_000,
      cycles: 4,
      safetyPauseWallet: QUOTE_FAIL_WALLET,
    });

    expect(prepCalls, "only the first cycle reaches entry prep; backoff stops retries").toBe(1);
    expect(
      outcome.decisions.some(
        (d) =>
          d.poolAddress === QUOTE_FAIL_POOL &&
          d.action === "ENTER" &&
          d.error?.includes("SWAP_QUOTE_FAILED") === true,
      ),
      "the first attempt records the quote failure",
    ).toBe(true);
    expect(
      outcome.decisions.some(
        (d) => d.poolAddress === QUOTE_FAIL_POOL && d.reasoning.includes("[entry-backoff]"),
      ),
      "later cycles are suppressed by the entry backoff gate",
    ).toBe(true);
    expect(
      outcome.safetyPause,
      "an unfillable swap quote is a funding-capacity condition, not an execution failure",
    ).toBeNull();
  }, 25_000);
});

// ─── 3. Idle-redeploy live ENTER ─────────────────────────────────────────────

const REDEPLOY_POOL = "PoolDeepRedeploy11111111111111111111111";

describe("idle-redeploy — live ENTER through the redeploy tail", () => {
  it("opens the widened redeploy position via adapter.enterPosition (not paper)", async () => {
    const enterCalls: Array<{ poolAddress: string; sizeUsd: number }> = [];
    let seq = 0;
    const usdcHoldings = new Map<string, { amountAtomic: bigint; decimals: number }>();
    usdcHoldings.set(USDC_MINT, { amountAtomic: 20_000_000_000n, decimals: 6 }); // $20k idle
    const adapter = makeLiveAdapter(
      { [REDEPLOY_POOL]: makePool({ address: REDEPLOY_POOL }) },
      {
        getWalletHoldings: () => Effect.succeed(usdcHoldings),
        getBinArray: () => Effect.succeed(makeBinArray()),
        // Dynamic provider prints for the idle-capital valuation (USDC
        // included — there is no $1 par fallback anymore).
        getTokenPrices: () => Effect.succeed({ [USDC_MINT]: 1, [SOL_MINT]: 150 }),
        enterPosition: (poolAddress, _lower, _upper, positionSizeUsd) =>
          Effect.sync(() => {
            seq += 1;
            enterCalls.push({ poolAddress, sizeUsd: positionSizeUsd });
            return {
              positionPubKey: `live-redeploy-pos-${seq}`,
              txSignature: `tx-live-redeploy-${seq}`,
              depositMode: "two-sided" as const,
              amountXUsd: positionSizeUsd / 2,
              amountYUsd: positionSizeUsd / 2,
              entryOverheadUsd: 2.96,
            };
          }),
      },
    );
    const layer = makeLiveLayer({
      adapter,
      datapi: { getPoolData: () => Effect.succeed(makeDatapiStats({ address: REDEPLOY_POOL })) },
      configOverrides: {
        watchlistPools: [REDEPLOY_POOL],
        idleRedeployEnabled: true,
        idleRedeployThresholdUsd: 500,
        idleRedeployMaxSizeUsd: 2000,
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
      },
    });

    const outcome = await runProgramWindow(layer, {
      poolAddress: REDEPLOY_POOL,
      windowMs: 2_500,
    });

    // Normal conservative ENTER ($500) + the widened live redeploy ($2,000):
    // both went through the adapter, in that order.
    expect(enterCalls.map((c) => c.sizeUsd)).toEqual([500, 2000]);
    expect(enterCalls.every((c) => c.poolAddress === REDEPLOY_POOL)).toBe(true);

    expect(outcome.positions).toHaveLength(2);
    const byPubkey = new Map(outcome.positions.map((p) => [p.positionPubKey, p]));
    expect([...byPubkey.keys()].sort((a, b) => String(a).localeCompare(String(b)))).toEqual([
      "live-redeploy-pos-1",
      "live-redeploy-pos-2",
    ]);
    for (const pos of outcome.positions) {
      expect(pos.positionId).toBe(pos.positionPubKey);
      expect(pos.poolAddress).toBe(REDEPLOY_POOL);
    }
    expect(byPubkey.get("live-redeploy-pos-1")!.depositedUsd).toBe(500);
    expect(byPubkey.get("live-redeploy-pos-2")!.depositedUsd).toBe(2000);

    // Decision provenance: the redeploy row is the live tail's audit record,
    // executed, paperTrading=false, bound to the second adapter pubkey.
    const redeployDecisions = outcome.decisions.filter(
      (d) => d.reasoning.includes("[idle-redeploy]") && d.action === "ENTER",
    );
    expect(redeployDecisions).toHaveLength(1);
    expect(redeployDecisions[0]!.executed).toBe(true);
    expect(redeployDecisions[0]!.paperTrading).toBe(false);
    expect(redeployDecisions[0]!.riskResult.approved).toBe(true);
    expect(redeployDecisions[0]!.positionId).toBe("live-redeploy-pos-2");

    const enterEvents = outcome.events.filter((e) => e.event === "ENTER");
    expect(
      enterEvents.map((e) => e.positionPubKey).sort((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(["live-redeploy-pos-1", "live-redeploy-pos-2"]);
  }, 20_000);
});
