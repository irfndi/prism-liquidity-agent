/**
 * Fast held-position risk watchdog (`POSITION_RISK_POLL_MS`) and its
 * inter-cycle scheduler slicing.
 *
 * Verifies:
 *   - inter-cycle fast tick runs the poll between cycles, never overlaps a
 *     cycle, skips when no positions are held, and skips when poll ms = 0;
 *   - the poll fires `[position-loss-cap]` and `[tremor-exit]` on held paper
 *     positions, closing through the real paper executor with audit, alert,
 *     cooldown, DB close and tremor-state cleanup;
 *   - the STRICT NON-DISTORTION INVARIANT: no `pool_snapshots` writes, no
 *     ENTER/REBALANCE, no OOR-counter mutation, only unique held pools read;
 *   - fail-open on RPC errors (per pool, other held pools still evaluated);
 *   - normal scan cycles also get `[tremor-exit]` protection in paper mode.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import {
  DbService,
  EntryPrepService,
  StrategyService,
  type AdapterApi,
  type AuditApi,
  type DbApi,
  type DecisionRecord,
  type EngineAlert,
  type MemoryApi,
  type RevenueConfigApi,
} from "../engine/services.js";
import { DbLive } from "../engine/db-service.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { installPositionRiskWatchdog } from "../engine/cycle/position-risk-watchdog.js";
import { runLiveProgramLifecycle } from "../engine/cycle/program-lifecycle.js";
import { TremorTracker } from "../engine/tremor-exit.js";
import { paperCloseCostDepsFromConfig } from "../engine/paper-ledger.js";
import type { AppConfig } from "../engine/config-service.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { PoolState } from "../engine/types.js";
import { program } from "../engine/program.js";
import { AuditService } from "../engine/services.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeDatapiStats,
  makePosition,
  makePool,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

const HAS_BLOOD_TOOLCHAIN = hasBloodToolchain();
const BLOOD_PACKAGE_DIR = join(new URL("..", import.meta.url).pathname, "native/blood");
let bloodBinaryDir = "";
let previousBloodBin: string | undefined;

beforeAll(() => {
  if (!HAS_BLOOD_TOOLCHAIN) return;
  bloodBinaryDir = mkdtempSync(join(tmpdir(), "blood-watchdog-"));
  const binary = join(bloodBinaryDir, "prism-blood-kernels");
  execFileSync("blood", ["build", "-o", binary], {
    cwd: BLOOD_PACKAGE_DIR,
    stdio: "pipe",
    timeout: 180_000,
  });
  previousBloodBin = process.env.PRISM_BLOOD_BIN;
  process.env.PRISM_BLOOD_BIN = binary;
}, 240_000);

afterAll(() => {
  if (previousBloodBin === undefined) delete process.env.PRISM_BLOOD_BIN;
  else process.env.PRISM_BLOOD_BIN = previousBloodBin;
  if (bloodBinaryDir.length > 0) rmSync(bloodBinaryDir, { recursive: true, force: true });
});

const POOL = "PoolWatchdog111111111111111111111111111111111";
const POOL_B = "PoolWatchdogB11111111111111111111111111111111";
const POSITION_ID = "paper-watchdog-position";

function paperPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ...makePosition({
      positionId: POSITION_ID,
      poolAddress: POOL,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      entryPriceUsd: 150,
      entryAmountXUsd: 500,
      entryAmountYUsd: 500,
      timestamp: Date.now() - 60_000,
    }),
    // makePosition pins default range/counters after its overrides; restate the
    // fixture's wide range and caller overrides explicitly.
    activeBinId: 5000,
    lowerBinId: 4800,
    upperBinId: 5200,
    oorCycleCount: 0,
    outOfRangeSince: null,
    ...overrides,
  };
}

async function acquireDb(): Promise<DbApi> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* DbService;
      }),
      DbLive(":memory:"),
    ),
  );
}

async function acquireStrategy() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* StrategyService;
      }),
      StrategyLive,
    ),
  );
}

interface WatchdogCounters {
  enter: number;
  rebalance: number;
  poolStateCalls: string[];
  prefetchCalls: string[][];
  snapshotSaves: number;
}

interface WatchdogHarness {
  readonly rt: LiveProgramRuntime;
  readonly db: DbApi;
  readonly decisions: DecisionRecord[];
  readonly alerts: EngineAlert[];
  readonly counters: WatchdogCounters;
}

async function makeHarness(
  options: {
    readonly config?: Partial<AppConfig>;
    readonly pools?: Record<string, PoolState>;
    readonly failPools?: ReadonlySet<string>;
    readonly adapterOverrides?: Partial<AdapterApi>;
  } = {},
): Promise<WatchdogHarness> {
  const db = await acquireDb();
  const strategy = await acquireStrategy();
  const config = defaultAppConfig({
    paperTrading: true,
    watchlistPools: [POOL],
    tremorExitMinDrops: 2,
    ...options.config,
  });
  const pools = options.pools ?? { [POOL]: makePool({ address: POOL, currentPrice: 150 }) };
  const failPools = options.failPools ?? new Set<string>();
  const counters: WatchdogCounters = {
    enter: 0,
    rebalance: 0,
    poolStateCalls: [],
    prefetchCalls: [],
    snapshotSaves: 0,
  };
  const baseAdapter = makeAdapter(pools);
  const adapter: AdapterApi = {
    ...baseAdapter,
    ...options.adapterOverrides,
    getPoolState: (address, opts) => {
      counters.poolStateCalls.push(address);
      if (failPools.has(address)) {
        return Effect.fail(new Error(`rpc down for ${address}`));
      }
      return baseAdapter.getPoolState(address, opts);
    },
    enterPosition: (...args) => {
      counters.enter += 1;
      return baseAdapter.enterPosition(...args);
    },
    rebalancePosition: (...args) => {
      counters.rebalance += 1;
      return baseAdapter.rebalancePosition(...args);
    },
    prefetchActiveSlices: (addresses) => {
      counters.prefetchCalls.push([...addresses]);
      return Effect.void;
    },
  };
  const dbWithCounters: DbApi = {
    ...db,
    saveSnapshot: (snapshot) => {
      counters.snapshotSaves += 1;
      return db.saveSnapshot(snapshot);
    },
  };
  const decisions: DecisionRecord[] = [];
  const audit: AuditApi = {
    recordDecision: (record) =>
      Effect.sync(() => {
        decisions.push(record);
      }),
    getRecentDecisions: () => Effect.succeed(decisions),
  };
  const alerts: EngineAlert[] = [];
  const memoryStub = asOwner<MemoryApi>({
    upsert: () => Effect.void,
    initialize: () => Effect.void,
  });
  const revenueStub = asOwner<RevenueConfigApi>({
    getConfig: () =>
      Effect.succeed({
        tier: "free",
        platformFeeRate: 0,
        revenueShareEnabled: false,
        revenueShareOperatorPct: 0,
        feeWalletAddress: "",
      }),
  });
  const rt = asOwner<LiveProgramRuntime>({
    config,
    adapter,
    executionWalletAddress: null,
    autonomousExecution: null,
    strategy,
    memory: memoryStub,
    db: dbWithCounters,
    revenueConfigSvc: revenueStub,
    audit,
    alertSvc: {
      sendAlert: (alert: EngineAlert) =>
        Effect.sync(() => {
          alerts.push(alert);
        }),
      recordFeeClaim: () => Effect.void,
    },
    trackedPositions: new Map<string, PositionRecord>(),
    tremorTracker: new TremorTracker(),
    shuttingDown: false,
    cycleInFlight: false,
    reconcileRequestedPools: new Set<string>(),
    unpricedExitWarnedPools: new Set<string>(),
    liveCycleSolPriceUsd: null,
    paperCashUsd: 10_000,
    paperRentLockedUsd: 0,
    entrySolPriceUsd: 0,
    paperCostDispatchDeps: () => ({
      ...paperCloseCostDepsFromConfig(config, null),
      solPriceUsd: config.solPriceUsd,
      rebalanceCostUsd: 0,
      debitPaperCash: (sizeUsd: number) => {
        if (Number.isFinite(sizeUsd) && sizeUsd >= 0) rt.paperCashUsd -= sizeUsd;
      },
      creditPaperCash: (netCreditUsd: number) => {
        if (Number.isFinite(netCreditUsd)) rt.paperCashUsd += netCreditUsd;
      },
      lockPaperRent: (rentLockUsd: number) => {
        if (Number.isFinite(rentLockUsd) && rentLockUsd >= 0) rt.paperRentLockedUsd += rentLockUsd;
      },
      releasePaperRent: (rentLockUsd: number) => {
        if (Number.isFinite(rentLockUsd) && rentLockUsd >= 0) {
          rt.paperRentLockedUsd = Math.max(rt.paperRentLockedUsd - rentLockUsd, 0);
        }
      },
    }),
    runnerDispatchDeps: () => ({ poolAprByAddress: new Map() }),
    harvestDispatchDeps: () => ({
      harvestGate: {
        harvestMinNetUsd: config.harvestMinNetUsd,
        harvestMaxCostPct: config.harvestMaxCostPct,
        harvestTxCostUsdEst: config.harvestTxCostUsdEst,
      },
    }),
    liveCostDispatchDeps: () => ({
      runnerSwapCostPct: config.runnerSwapCostPct,
      feeCaptureHarvestCostUsd: config.feeCaptureHarvestCostUsd,
    }),
    rugDispatchDeps: () => ({
      rugExitLossPct: config.rugExitLossPct,
      rugTokenBlockMs: config.rugTokenBlockMs,
      stablecoinMints: config.stablecoinMints,
    }),
    capitalMinTicketUsd: () => 0,
    effectiveMaxOpenPositions: () => config.maxOpenPositions,
  });
  installPositionRiskWatchdog(rt);
  return { rt, db, decisions, alerts, counters };
}

function seedPosition(h: WatchdogHarness, position: PositionRecord): Promise<void> {
  h.rt.trackedPositions.set(position.positionId, position);
  return Effect.runPromise(h.db.savePosition(position));
}

function poll(h: WatchdogHarness): Promise<void> {
  return Effect.runPromise(
    Effect.provideService(h.rt.runHeldPositionRiskPoll(), EntryPrepService, {
      prepareEntryTokens: () => Effect.succeed(undefined),
    }),
  );
}

describe("position risk watchdog — protective exits on held paper positions", () => {
  it("fires [position-loss-cap] with clean close, cooldown, audit, alert, and zero snapshots", async () => {
    const pool = makePool({ address: POOL, currentPrice: 40 });
    const h = await makeHarness({ pools: { [POOL]: pool } });
    const pos = paperPosition({
      oorCycleCount: 2,
      outOfRangeSince: 1_700_000_000_000,
    });
    await seedPosition(h, pos);

    await poll(h);

    expect(h.decisions).toHaveLength(1);
    const decision = h.decisions[0]!;
    expect(decision.action).toBe("EXIT");
    expect(decision.executed).toBe(true);
    expect(decision.positionId).toBe(POSITION_ID);
    expect(decision.reasoning).toContain("[position-loss-cap]");
    expect(decision.reasoning).toContain("[risk-watchdog]");
    expect(decision.riskResult.approved).toBe(true);
    expect(decision.cycleId).toContain("risk-watchdog");

    const exitAlert = h.alerts.find((a) => a.type === "exit_executed");
    expect(exitAlert).toBeDefined();
    expect(exitAlert?.positionId).toBe(POSITION_ID);
    expect(exitAlert?.message).toContain("[risk-watchdog]");

    expect(h.rt.trackedPositions.size).toBe(0);
    expect(h.rt.tremorTracker.get(POSITION_ID)).toBeUndefined();

    const row = await Effect.runPromise(h.db.getPosition(POSITION_ID));
    expect(row).not.toBeNull();
    expect(row?.closedAt).not.toBeNull();
    expect(row?.realizedPnlUsd).not.toBeNull();
    // OOR cycle counters were never mutated by the watchdog.
    expect(row?.oorCycleCount).toBe(2);
    expect(row?.outOfRangeSince).toBe(1_700_000_000_000);

    const cooldown = await Effect.runPromise(h.db.getPoolCooldown(POOL));
    expect(cooldown).not.toBeNull();
    expect(cooldown?.reason).toBe("Loss-cap exit");
    expect(cooldown?.cooldownUntil).toBeGreaterThan(Date.now());

    expect(h.counters.enter).toBe(0);
    expect(h.counters.rebalance).toBe(0);
    expect(h.counters.snapshotSaves).toBe(0);
    expect(await Effect.runPromise(h.db.getSnapshotCount(POOL))).toBe(0);
    expect(h.counters.poolStateCalls).toEqual([POOL]);
    expect(h.counters.prefetchCalls).toEqual([[POOL]]);
  });

  it.skipIf(!HAS_BLOOD_TOOLCHAIN)(
    "fires [tremor-exit] bounce after repeated flash-dump tremors (HELP-SOL sequence)",
    async () => {
      const pool = makePool({ address: POOL, currentPrice: 132 }); // −8.02% severe dip
      const h = await makeHarness({
        pools: { [POOL]: pool },
        config: { minReentryCooldownMs: 3_600_000 },
      });
      const pos = paperPosition({ oorCycleCount: 2, outOfRangeSince: 1_700_000_000_000 });
      await seedPosition(h, pos);

      // First dip arms via severe single dip; no exit yet.
      await poll(h);
      expect(h.decisions).toHaveLength(0);
      expect(h.rt.trackedPositions.size).toBe(1);
      expect(h.rt.tremorTracker.get(POSITION_ID)?.severeHitAtMs).not.toBeNull();
      expect(await Effect.runPromise(h.db.getSnapshotCount(POOL))).toBe(0);

      // Prolonged dip (still in dip) counts once; no exit.
      pool.currentPrice = 131.5;
      await poll(h);
      expect(h.decisions).toHaveLength(0);

      pool.currentPrice = 132.2;
      await poll(h);
      expect(h.decisions).toHaveLength(0);

      // Bounce to −1.82% (≥ −2.5% ceiling) fires the bounce exit.
      pool.currentPrice = 145;
      await poll(h);

      expect(h.decisions).toHaveLength(1);
      const decision = h.decisions[0]!;
      expect(decision.action).toBe("EXIT");
      expect(decision.executed).toBe(true);
      expect(decision.reasoning).toContain("[tremor-exit]");
      expect(decision.reasoning).toContain("bounce");
      expect(decision.reasoning).toContain("[risk-watchdog]");
      expect(h.rt.trackedPositions.size).toBe(0);
      expect(h.rt.tremorTracker.get(POSITION_ID)).toBeUndefined();

      const row = await Effect.runPromise(h.db.getPosition(POSITION_ID));
      expect(row?.closedAt).not.toBeNull();
      expect(row?.oorCycleCount).toBe(2);
      expect(row?.outOfRangeSince).toBe(1_700_000_000_000);

      const cooldown = await Effect.runPromise(h.db.getPoolCooldown(POOL));
      expect(cooldown).not.toBeNull();
      expect(cooldown?.reason).toContain("Re-entry cooldown after exit");

      const exitAlert = h.alerts.find((a) => a.type === "exit_executed");
      expect(exitAlert?.positionId).toBe(POSITION_ID);
      expect(h.counters.enter).toBe(0);
      expect(h.counters.rebalance).toBe(0);
      expect(h.counters.snapshotSaves).toBe(0);
      expect(await Effect.runPromise(h.db.getSnapshotCount(POOL))).toBe(0);
    },
  );

  it("refreshes marks without writing snapshots, ENTER/REBALANCE or OOR counters when no gate fires", async () => {
    const pool = makePool({ address: POOL, currentPrice: 150 });
    const h = await makeHarness({ pools: { [POOL]: pool } });
    const pos = paperPosition({ oorCycleCount: 1, outOfRangeSince: null });
    await seedPosition(h, pos);

    await poll(h);

    expect(h.decisions).toHaveLength(0);
    expect(h.alerts).toHaveLength(0);
    expect(h.counters.enter).toBe(0);
    expect(h.counters.rebalance).toBe(0);
    expect(h.counters.snapshotSaves).toBe(0);
    expect(await Effect.runPromise(h.db.getSnapshotCount(POOL))).toBe(0);
    expect(h.counters.poolStateCalls).toEqual([POOL]);
    expect(h.counters.prefetchCalls).toEqual([[POOL]]);

    const row = await Effect.runPromise(h.db.getPosition(POSITION_ID));
    expect(row?.oorCycleCount).toBe(1);
    expect(row?.outOfRangeSince).toBeNull();
    expect(row?.currentValueUsd).toBeCloseTo(1_000, 2);
    expect(h.rt.trackedPositions.size).toBe(1);
  });

  it("skips with zero RPC when no positions are held", async () => {
    const pool = makePool({ address: POOL, currentPrice: 40 });
    const h = await makeHarness({ pools: { [POOL]: pool } });
    await poll(h);
    expect(h.counters.poolStateCalls).toEqual([]);
    expect(h.counters.prefetchCalls).toEqual([]);
    expect(h.decisions).toHaveLength(0);
    expect(h.alerts).toHaveLength(0);
  });

  it("executes a live protective EXIT through executeLive when paperTrading=false", async () => {
    const pool = makePool({ address: POOL, currentPrice: 150 });
    const h = await makeHarness({
      pools: { [POOL]: pool },
      config: { paperTrading: false, autonomousTokenMode: "live" },
      adapterOverrides: {
        hasWallet: () => true,
        getWalletAddress: () => "wallet-live",
        getPositionValueUsd: () => Effect.succeed(100),
      },
    });
    const pos = paperPosition({
      positionId: "live-watchdog-position",
      positionPubKey: "live-position-pubkey",
    });
    await seedPosition(h, pos);

    await poll(h);

    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0]?.action).toBe("EXIT");
    expect(h.decisions[0]?.executed).toBe(true);
    expect(h.decisions[0]?.reasoning).toContain("[position-loss-cap]");
    expect(h.decisions[0]?.reasoning).toContain("[risk-watchdog]");
    expect(h.rt.trackedPositions.size).toBe(0);
    const row = await Effect.runPromise(h.db.getPosition("live-watchdog-position"));
    expect(row?.closedAt).not.toBeNull();
    const cooldown = await Effect.runPromise(h.db.getPoolCooldown(POOL));
    expect(cooldown?.reason).toBe("Loss-cap exit");
    expect(h.counters.snapshotSaves).toBe(0);
    expect(await Effect.runPromise(h.db.getSnapshotCount(POOL))).toBe(0);
  });

  it("sends a critical exit_failed alert when the protective live EXIT fails", async () => {
    const pool = makePool({ address: POOL, currentPrice: 150 });
    const h = await makeHarness({
      pools: { [POOL]: pool },
      config: { paperTrading: false, autonomousTokenMode: "live" },
      adapterOverrides: {
        hasWallet: () => true,
        getWalletAddress: () => "wallet-live",
        getPositionValueUsd: () => Effect.succeed(100),
        exitPosition: () => Effect.fail(new Error("simulation revert")),
      },
    });
    const pos = paperPosition({
      positionId: "live-watchdog-fail-position",
      positionPubKey: "live-watchdog-fail-pubkey",
    });
    await seedPosition(h, pos);

    await poll(h);

    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0]?.action).toBe("EXIT");
    expect(h.decisions[0]?.executed).toBe(false);
    expect(h.rt.trackedPositions.has("live-watchdog-fail-position")).toBe(true);
    const alert = h.alerts.find((a) => a.type === "exit_failed");
    expect(alert).toBeDefined();
    expect(alert?.severity).toBe("critical");
    expect(alert?.positionId).toBe("live-watchdog-fail-position");
    expect(alert?.poolAddress).toBe(POOL);
    expect(alert?.message).toContain("[risk-watchdog] protective EXIT failed");
    expect(h.alerts.find((a) => a.type === "exit_executed")).toBeUndefined();
  });

  it("keeps protective EXITs deterministic under supervised mode (no ENTER/REBALANCE emitted)", async () => {
    const pool = makePool({ address: POOL, currentPrice: 40 });
    const h = await makeHarness({
      pools: { [POOL]: pool },
      config: { agentProposalMode: "supervised", autonomousTokenMode: "off" },
    });
    await seedPosition(h, paperPosition());
    await poll(h);
    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0]?.action).toBe("EXIT");
    expect(h.decisions[0]?.executed).toBe(true);
    expect(h.decisions.some((d) => d.action === "ENTER" || d.action === "REBALANCE")).toBe(false);
    expect(h.counters.enter).toBe(0);
    expect(h.counters.rebalance).toBe(0);
  });

  it("disables [tremor-exit] when TREMOR_EXIT_MIN_DROPS=0 (loss-cap still active)", async () => {
    const pool = makePool({ address: POOL, currentPrice: 132 });
    const h = await makeHarness({
      pools: { [POOL]: pool },
      config: { tremorExitMinDrops: 0 },
    });
    await seedPosition(h, paperPosition());
    await poll(h);
    pool.currentPrice = 145;
    await poll(h);
    expect(h.decisions).toHaveLength(0);
    expect(h.rt.trackedPositions.size).toBe(1);
  });

  it("fails open per pool on RPC errors: a failing pool never blocks another held pool", async () => {
    const poolA = makePool({ address: POOL, currentPrice: 40 });
    const poolB = makePool({ address: POOL_B, currentPrice: 40 });
    const h = await makeHarness({
      pools: { [POOL]: poolA, [POOL_B]: poolB },
      failPools: new Set([POOL]),
    });
    const posA = paperPosition({ positionId: "paper-fail-open-a", poolAddress: POOL });
    const posB = paperPosition({ positionId: "paper-fail-open-b", poolAddress: POOL_B });
    await seedPosition(h, posA);
    await seedPosition(h, posB);

    await poll(h);

    expect(h.counters.poolStateCalls).toEqual([POOL, POOL_B]);
    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0]?.positionId).toBe("paper-fail-open-b");
    expect(h.decisions[0]?.reasoning).toContain("[position-loss-cap]");
    expect(h.rt.trackedPositions.has("paper-fail-open-a")).toBe(true);
    expect(h.rt.trackedPositions.has("paper-fail-open-b")).toBe(false);
    expect(await Effect.runPromise(h.db.getSnapshotCount(POOL))).toBe(0);
    expect(await Effect.runPromise(h.db.getSnapshotCount(POOL_B))).toBe(0);
  });
});

describe("position risk watchdog — loss-cap fresh-observation confirmation", () => {
  const confirmConfig = {
    maxPositionLossPct: 0.1,
    tremorExitMinDrops: 0,
    takeProfitEnabled: false,
    ilProtectionEnabled: false,
  } as const;

  // The confirmation counts only observations spaced past the adapter's 60 s
  // mark cache, so these integration tests move wall-clock time between polls.
  // Fake Date only (Effect scheduling stays on real microtasks).
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Live-identity row so an exact mark can be injected (paper marks are
   *  range-clamped and cannot express a −11.6% vs −16% boundary precisely). */
  function liveMarkPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
    return paperPosition({
      positionId: POSITION_ID,
      positionPubKey: "live-confirm-loss-cap-pubkey",
      valueMarkKnown: true,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      highestValueUsd: 1_000,
      ...overrides,
    });
  }

  async function makeConfirmHarness(
    confirmPolls: number,
    initialMarkUsd: number,
  ): Promise<{ readonly h: WatchdogHarness; setMark: (markUsd: number) => void }> {
    let markUsd = initialMarkUsd;
    const h = await makeHarness({
      pools: { [POOL]: makePool({ address: POOL, currentPrice: 150 }) },
      config: {
        ...confirmConfig,
        positionLossCapConfirmPolls: confirmPolls,
        // Live identity so the injected mark is a real read mark and the close
        // executes through executeLive (paper mode refuses live-pubkey rows).
        paperTrading: false,
        autonomousTokenMode: "live",
      },
      adapterOverrides: {
        hasWallet: () => true,
        getWalletAddress: () => "wallet-live",
        getPositionValueUsd: () => Effect.succeed(markUsd),
      },
    });
    return { h, setMark: (next) => (markUsd = next) };
  }

  /** Live-mark harness whose valuation read can FAIL (null = unverified fallback). */
  async function makeUnverifiedMarkHarness(
    confirmPolls: number,
    initialMarkUsd: number,
    pool: PoolState,
  ): Promise<{ readonly h: WatchdogHarness; setMark: (markUsd: number | null) => void }> {
    let markUsd: number | null = initialMarkUsd;
    const h = await makeHarness({
      pools: { [POOL]: pool },
      config: {
        ...confirmConfig,
        positionLossCapConfirmPolls: confirmPolls,
        paperTrading: false,
        autonomousTokenMode: "live",
      },
      adapterOverrides: {
        hasWallet: () => true,
        getWalletAddress: () => "wallet-live",
        getPositionValueUsd: () => Effect.succeed(markUsd),
      },
    });
    return { h, setMark: (next) => (markUsd = next) };
  }

  it("requires two FRESH (>60 s apart) breach observations at confirmPolls 2", async () => {
    const { h } = await makeConfirmHarness(2, 884); // −11.6% on a −10% cap
    await seedPosition(h, liveMarkPosition());

    const t0 = Date.now();
    await poll(h);
    expect(h.decisions).toHaveLength(0);
    expect(h.rt.trackedPositions.size).toBe(1);
    expect(h.alerts).toHaveLength(0);
    expect(await Effect.runPromise(h.db.getSnapshotCount(POOL))).toBe(0);

    // t=30 s: inside the 60 s mark cache — the poll may replay the SAME cached
    // mark, so it must not count as a second observation and confirm an EXIT.
    vi.setSystemTime(t0 + 30_000);
    await poll(h);
    expect(h.decisions).toHaveLength(0);
    expect(h.rt.trackedPositions.size).toBe(1);

    // t=61 s: past the cache, a genuinely fresh breached read confirms.
    vi.setSystemTime(t0 + 61_000);
    await poll(h);
    expect(h.decisions).toHaveLength(1);
    const decision = h.decisions[0]!;
    expect(decision.action).toBe("EXIT");
    expect(decision.executed).toBe(true);
    expect(decision.reasoning).toContain("[position-loss-cap]");
    expect(decision.reasoning).toContain("[risk-watchdog]");
    expect(h.rt.trackedPositions.size).toBe(0);
    const row = await Effect.runPromise(h.db.getPosition(POSITION_ID));
    expect(row?.closedAt).not.toBeNull();
  });

  it("resets the streak on a healthy poll instead of confirming a stale breach", async () => {
    const { h, setMark } = await makeConfirmHarness(2, 884);
    await seedPosition(h, liveMarkPosition());

    const t0 = Date.now();
    await poll(h); // counted breach observation 1 — pending, no exit
    expect(h.decisions).toHaveLength(0);

    // t=30 s: −5% is back above the floor — a healthy poll resets immediately,
    // even though it is inside the cache window.
    vi.setSystemTime(t0 + 30_000);
    setMark(950);
    await poll(h);
    expect(h.decisions).toHaveLength(0);

    // t=61 s: breach again — this is a NEW episode, so it needs its own fresh
    // confirmation instead of landing the pre-reset observation.
    vi.setSystemTime(t0 + 61_000);
    setMark(884);
    await poll(h);
    expect(h.decisions).toHaveLength(0);
    expect(h.rt.trackedPositions.size).toBe(1);

    // t=122 s: second fresh breach observation confirms.
    vi.setSystemTime(t0 + 122_000);
    await poll(h);
    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0]?.reasoning).toContain("[position-loss-cap]");
    expect(h.rt.trackedPositions.size).toBe(0);
  });

  it("does not confirm from an unverified fallback mark, even a breached one", async () => {
    // −11.6% verified at t=0; the $115.20 pool price makes the HODL fallback
    // (≈$884) a BREACH but not a severe one, so only the confirmation gate —
    // not the 1.5× bypass — decides whether the second poll exits.
    const pool = makePool({ address: POOL, currentPrice: 115.2 });
    const { h, setMark } = await makeUnverifiedMarkHarness(2, 884, pool);
    await seedPosition(h, liveMarkPosition());

    const t0 = Date.now();
    await poll(h); // verified breach observation 1 — pending
    expect(h.decisions).toHaveLength(0);

    vi.setSystemTime(t0 + 61_000);
    setMark(null); // live valuation read failed → unverified fallback substituted
    await poll(h);
    const pos = h.rt.trackedPositions.get(POSITION_ID);
    expect(pos?.valueMarkKnown).toBe(false);
    // The fallback estimate WAS below the −10% floor (≈$884 on $1,000), so an
    // unguarded second observation would have confirmed the EXIT here.
    expect(pos?.currentValueUsd ?? Number.NaN).toBeGreaterThan(850);
    expect(pos?.currentValueUsd ?? Number.NaN).toBeLessThan(900);
    expect(h.decisions).toHaveLength(0);
    expect(h.rt.trackedPositions.size).toBe(1);

    // t=122 s: a true verified breach confirms the PRESERVED streak.
    vi.setSystemTime(t0 + 122_000);
    setMark(884);
    await poll(h);
    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0]?.reasoning).toContain("[position-loss-cap]");
    expect(h.rt.trackedPositions.size).toBe(0);
  });

  it("does not let an unverified healthy fallback clear a pending breach streak", async () => {
    // $150 pool price makes the HODL fallback read healthy (≈$1,000) while the
    // live valuation read fails — it must neither reset nor count the streak.
    const pool = makePool({ address: POOL, currentPrice: 150 });
    const { h, setMark } = await makeUnverifiedMarkHarness(2, 884, pool);
    await seedPosition(h, liveMarkPosition());

    const t0 = Date.now();
    await poll(h); // verified breach observation 1 — pending
    expect(h.decisions).toHaveLength(0);

    vi.setSystemTime(t0 + 30_000);
    setMark(null);
    await poll(h);
    const pos = h.rt.trackedPositions.get(POSITION_ID);
    expect(pos?.valueMarkKnown).toBe(false);
    expect(pos?.currentValueUsd ?? 0).toBeGreaterThan(900);
    expect(h.decisions).toHaveLength(0);

    // t=61 s: the real verified breach is the second FRESH observation, so the
    // pending t=0 streak still confirms (the fallback never cleared it).
    vi.setSystemTime(t0 + 61_000);
    setMark(884);
    await poll(h);
    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0]?.reasoning).toContain("[position-loss-cap]");
    expect(h.rt.trackedPositions.size).toBe(0);
  });

  it("bypasses confirmation on a severe 1.5× crash (a rug never waits a poll)", async () => {
    const { h } = await makeConfirmHarness(5, 840); // −16% ≥ 1.5 × 10% cap
    await seedPosition(h, liveMarkPosition());

    await poll(h);

    expect(h.decisions).toHaveLength(1);
    const decision = h.decisions[0]!;
    expect(decision.action).toBe("EXIT");
    expect(decision.executed).toBe(true);
    expect(decision.reasoning).toContain("[position-loss-cap]");
    expect(decision.reasoning).toContain("[risk-watchdog]");
    expect(h.rt.trackedPositions.size).toBe(0);
    const row = await Effect.runPromise(h.db.getPosition(POSITION_ID));
    expect(row?.closedAt).not.toBeNull();
  });

  it("keeps the shipped single-poll behavior at confirmPolls 1", async () => {
    const { h } = await makeConfirmHarness(1, 884);
    await seedPosition(h, liveMarkPosition());

    await poll(h);

    expect(h.decisions).toHaveLength(1);
    expect(h.decisions[0]?.reasoning).toContain("[position-loss-cap]");
    expect(h.rt.trackedPositions.size).toBe(0);
  });
});

describe("position risk watchdog — fresh mark on drawdown", () => {
  const bypassConfig = {
    maxPositionLossPct: 0.1,
    tremorExitMinDrops: 0,
    takeProfitEnabled: false,
    ilProtectionEnabled: false,
  } as const;

  interface MarkReadCall {
    readonly poolAddress: string;
    readonly positionPubKey: string;
    readonly options: { readonly bypassCache?: boolean } | undefined;
    readonly argCount: number;
  }

  async function makeMarkHarness(
    initialMarkUsd: number,
    opts: { readonly confirmPolls?: number; readonly pool?: PoolState } = {},
  ): Promise<{
    readonly h: WatchdogHarness;
    readonly calls: MarkReadCall[];
    readonly setMark: (markUsd: number) => void;
  }> {
    let markUsd = initialMarkUsd;
    const calls: MarkReadCall[] = [];
    const h = await makeHarness({
      pools: { [POOL]: opts.pool ?? makePool({ address: POOL, currentPrice: 150 }) },
      config: {
        ...bypassConfig,
        positionLossCapConfirmPolls: opts.confirmPolls ?? 1,
        paperTrading: false,
        autonomousTokenMode: "live",
      },
      adapterOverrides: {
        hasWallet: () => true,
        getWalletAddress: () => "wallet-live",
        getPositionValueUsd: (...args) => {
          const [poolAddress, positionPubKey, options] = args;
          calls.push({ poolAddress, positionPubKey, options, argCount: args.length });
          return Effect.succeed(markUsd);
        },
      },
    });
    return { h, calls, setMark: (next) => (markUsd = next) };
  }

  function livePosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
    return paperPosition({
      positionId: POSITION_ID,
      positionPubKey: "live-drawdown-bypass-pubkey",
      valueMarkKnown: true,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      highestValueUsd: 1_000,
      ...overrides,
    });
  }

  it("keeps the default cached mark read for a healthy in-range position", async () => {
    const { h, calls } = await makeMarkHarness(1_000);
    await seedPosition(h, livePosition());

    await poll(h);

    expect(h.decisions).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toBeUndefined();
    expect(calls[0]?.argCount).toBe(2);
  });

  it("bypasses cache when mark drawdown reaches half the effective loss cap", async () => {
    // −5% on a −10% cap is exactly half the cap threshold.
    const { h, calls } = await makeMarkHarness(950);
    await seedPosition(h, livePosition({ currentValueUsd: 950 }));

    await poll(h);

    expect(h.decisions).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toEqual({ bypassCache: true });
  });

  it("keeps the cached path just above half the effective loss cap", async () => {
    // −4.9% on a −10% cap stays below the half-cap bypass threshold.
    const { h, calls } = await makeMarkHarness(951);
    await seedPosition(h, livePosition({ currentValueUsd: 951 }));

    await poll(h);

    expect(h.decisions).toHaveLength(0);
    expect(calls[0]?.options).toBeUndefined();
  });

  it("bypasses cache when the active bin is below the position range", async () => {
    const pool = makePool({ address: POOL, activeBinId: 4_799, currentPrice: 150 });
    const { h, calls } = await makeMarkHarness(1_000, { pool });
    await seedPosition(h, livePosition());

    await poll(h);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toEqual({ bypassCache: true });
  });

  it("bypasses cache when the position is flagged out of range", async () => {
    const { h, calls } = await makeMarkHarness(1_000);
    await seedPosition(h, livePosition({ outOfRangeSince: Date.now() - 60_000 }));

    await poll(h);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toEqual({ bypassCache: true });
  });

  it("bypasses cache while a loss-cap breach confirmation streak is pending", async () => {
    const { h, calls, setMark } = await makeMarkHarness(884, { confirmPolls: 2 });
    await seedPosition(h, livePosition());

    // Poll 1: healthy seeded mark → cached default read; the fresh breached
    // mark (−11.6% on a −10% cap) leaves a pending streak without exiting.
    await poll(h);
    expect(h.decisions).toHaveLength(0);
    expect(calls[0]?.options).toBeUndefined();

    // Poll 2: even with a healthy-looking row mark, the pending streak forces
    // a fresh read instead of replaying the cached mark.
    const tracked = h.rt.trackedPositions.get(POSITION_ID);
    expect(tracked).toBeDefined();
    if (tracked !== undefined) tracked.currentValueUsd = 990;
    setMark(990);
    await poll(h);
    expect(h.decisions).toHaveLength(0);
    expect(calls[1]?.options).toEqual({ bypassCache: true });

    // Poll 3: the healthy fresh read cleared the streak → default cached path.
    await poll(h);
    expect(calls[2]?.options).toBeUndefined();
  });
});

describe("position risk watchdog — implausible mark spike guard", () => {
  const SPIKE = 78_750.28;

  function spikePosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
    return paperPosition({
      positionPubKey: "live-spike-watchdog-pubkey",
      depositedUsd: 52.87,
      currentValueUsd: 52.87,
      highestValueUsd: 52.87,
      entryPriceUsd: 100,
      entryAmountXUsd: 26.435,
      entryAmountYUsd: 26.435,
      valueMarkKnown: true,
      ...overrides,
    });
  }

  function armTremor(h: WatchdogHarness): void {
    const now = Date.now();
    h.rt.tremorTracker.commit(POSITION_ID, {
      exit: false,
      reason: null,
      valid: true,
      pnlBps: -600,
      tremorCount: 2,
      armed: true,
      state: {
        tremorTimestampsMs: [now - 2, now - 1],
        inDip: true,
        severeHitAtMs: null,
        hasRecoveredSinceArm: false,
      },
      reasoning: null,
    });
    expect(h.rt.tremorTracker.get(POSITION_ID)?.tremorTimestampsMs).toHaveLength(2);
  }

  it.skipIf(!HAS_BLOOD_TOOLCHAIN)(
    "skips tremor, take-profit and loss-cap on a rejected 1,489× mark spike",
    async () => {
      const pool = makePool({ address: POOL, currentPrice: 200 }); // above the TP target
      const h = await makeHarness({
        pools: { [POOL]: pool },
        config: {
          takeProfitEnabled: true,
          takeProfitPct: 0.1,
          tremorExitMinDrops: 2,
          maxPositionLossPct: 0.35,
        },
        adapterOverrides: { getPositionValueUsd: () => Effect.succeed(SPIKE) },
      });
      const pos = spikePosition();
      await seedPosition(h, pos);
      // Two flash-dump tremors armed: the spike would read as a violent bounce.
      armTremor(h);

      await poll(h);

      expect(h.decisions).toHaveLength(0);
      expect(h.alerts).toHaveLength(0);
      expect(h.rt.trackedPositions.size).toBe(1);
      expect(pos.currentValueUsd).toBeCloseTo(52.87, 6);
      expect(pos.highestValueUsd).toBeCloseTo(52.87, 6);
      // The rejected observation leaves the mark unverified for concurrent
      // consumers, exactly like a failed read.
      expect(pos.valueMarkKnown).toBe(false);
      // The rejected mark was not persisted.
      const row = await Effect.runPromise(h.db.getPosition(POSITION_ID));
      expect(row?.currentValueUsd).toBeCloseTo(52.87, 6);
      expect(row?.highestValueUsd).toBeCloseTo(52.87, 6);

      // Control: the same tremors + a plausible mark DO fire the bounce exit
      // (the guard suppresses the glitch, not the rule).
      const control = await makeHarness({
        pools: { [POOL]: pool },
        config: {
          takeProfitEnabled: true,
          takeProfitPct: 0.1,
          tremorExitMinDrops: 2,
          maxPositionLossPct: 0.35,
        },
        adapterOverrides: { getPositionValueUsd: () => Effect.succeed(78.75) },
      });
      await seedPosition(control, spikePosition());
      armTremor(control);
      await poll(control);
      expect(control.decisions).toHaveLength(1);
      expect(control.decisions[0]?.reasoning).toContain("[tremor-exit]");
    },
  );

  it("skips take-profit alone when the mark is a rejected spike", async () => {
    const pool = makePool({ address: POOL, currentPrice: 200 });
    const h = await makeHarness({
      pools: { [POOL]: pool },
      config: {
        takeProfitEnabled: true,
        takeProfitPct: 0.1,
        tremorExitMinDrops: 0,
        maxPositionLossPct: 0,
      },
      adapterOverrides: { getPositionValueUsd: () => Effect.succeed(SPIKE) },
    });
    const pos = spikePosition({ positionId: "live-spike-tp-only" });
    await seedPosition(h, pos);

    await poll(h);
    expect(h.decisions).toHaveLength(0);
    expect(h.rt.trackedPositions.size).toBe(1);

    // Control: a plausible mark on the same configuration fires [tp-target].
    const control = await makeHarness({
      pools: { [POOL]: pool },
      config: {
        takeProfitEnabled: true,
        takeProfitPct: 0.1,
        tremorExitMinDrops: 0,
        maxPositionLossPct: 0,
      },
      adapterOverrides: { getPositionValueUsd: () => Effect.succeed(120) },
    });
    await seedPosition(control, spikePosition({ positionId: "live-tp-control" }));
    await poll(control);
    expect(control.decisions).toHaveLength(1);
    expect(control.decisions[0]?.reasoning).toContain("[tp-target]");
  });
});

describe("position risk watchdog — normal scan-cycle [tremor-exit] (paper mode)", () => {
  it.skipIf(!HAS_BLOOD_TOOLCHAIN)(
    "fires [tremor-exit] in a full scan cycle after a severe dip and bounce",
    async () => {
      const prices = [132, 145];
      let getPoolCalls = 0;
      const basePool = makePool({ address: POOL, currentPrice: 150 });
      const adapter = makeAdapter(
        { [POOL]: basePool },
        {
          getPoolState: () => {
            const price = prices[Math.min(getPoolCalls, prices.length - 1)] ?? 150;
            getPoolCalls += 1;
            basePool.currentPrice = price;
            return Effect.succeed({ ...basePool, currentPrice: price });
          },
        },
      );
      const layer = makeTestLayer({
        adapter,
        datapi: {
          getPoolData: () =>
            Effect.succeed(
              makeDatapiStats({
                address: POOL,
                tvlUsd: 100_000,
                volume24hUsd: 30_000,
                fees24hUsd: 2_000,
              }),
            ),
        },
        configOverrides: {
          watchlistPools: [POOL],
          paperTrading: true,
          scanIntervalMs: 120,
          tremorExitMinDrops: 2,
          maxPositionLossPct: 0.35,
          positionRiskPollMs: 0,
          minPoolTvlUsd: 0,
          minBinUtilization: 0,
          volumeAuthThreshold: 0,
          ilProtectionEnabled: false,
          trailingStopPct: 0.5,
        },
      });
      const test = Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(paperPosition());
        yield* runProgramCycle(program, { cycles: 2, fallbackMs: 4_000 });
        const audit = yield* AuditService;
        return yield* audit.getRecentDecisions(200);
      });
      const decisions = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<DecisionRecord>, Error, never>>(
          Effect.provide(test, layer),
        ),
      );
      const tremorExit = decisions.find(
        (d) =>
          d.poolAddress === POOL &&
          d.action === "EXIT" &&
          d.executed &&
          d.reasoning.includes("[tremor-exit]"),
      );
      expect(tremorExit, "normal scan cycle should fire [tremor-exit] on the bounce").toBeDefined();
      expect(tremorExit?.reasoning).toContain("bounce");
    },
    15_000,
  );
});

// ─── Scheduler slicing tests (runLiveProgramLifecycle) ────────────────────────

interface LifecycleObservation {
  readonly scans: number;
  readonly polls: number;
  readonly pollSawCycleInFlight: boolean[];
  readonly pollOffsetsMs: number[];
  readonly overlapWithScan: boolean;
  readonly finalCycleInFlight: boolean;
}

async function observeLifecycle(options: {
  readonly scanIntervalMs: number;
  readonly positionRiskPollMs: number;
  readonly heldPositions: number;
  readonly externalBusyMs?: number;
}): Promise<LifecycleObservation> {
  const pollSawCycleInFlight: boolean[] = [];
  const pollOffsetsMs: number[] = [];
  const observed = {
    scans: 0,
    polls: 0,
    overlapWithScan: false,
    finalCycleInFlight: true,
  };
  let runtime!: LiveProgramRuntime;
  let scanActive = false;
  let externalBusy = false;
  let firstCycleDoneAt = 0;
  const trackedPositions = new Map<string, PositionRecord>();
  for (let i = 0; i < options.heldPositions; i += 1) {
    trackedPositions.set(`pos-${i}`, paperPosition({ positionId: `pos-${i}` }));
  }
  const config = defaultAppConfig({
    scanIntervalMs: options.scanIntervalMs,
    positionRiskPollMs: options.positionRiskPollMs,
    paperTrading: true,
    autoUpdate: false,
    versionPolicyEnabled: false,
    forceUpdateEnabled: false,
    updateCheckIntervalMs: 10 ** 15,
  });
  runtime = asOwner<LiveProgramRuntime>({
    config,
    db: {
      getMetadata: () => Effect.succeed(null),
      setMetadata: () => Effect.void,
      deleteMetadata: () => Effect.void,
    },
    memory: { initialize: () => Effect.void },
    adapter: { hasWallet: () => false, getWalletAddress: () => null },
    trackedPositions,
    shuttingDown: false,
    cycleInFlight: false,
    lastTxHistorySweepAtMs: 0,
    raydiumPaperRefreshFiber: null,
    orcaPaperRefreshFiber: null,
    dlmmProPaperRefreshFiber: null,
    scheduleRaydiumPaperRefresh: () => Effect.void,
    scheduleOrcaPaperRefresh: () => Effect.void,
    scheduleDlmmProPaperRefresh: () => Effect.void,
    approvedPoolAddresses: [],
    marketScanPools: new Set<string>(),
    autonomousCandidatePoolAddresses: new Set<string>(),
    reconcileRequestedPools: new Set<string>(),
    refreshPoolsToScan: async () => {},
    maybeScheduleTxHistoryBackfill: () => Effect.void,
    claimAllFees: () => Effect.void,
    removeShutdownListeners: () => {},
    runHeldPositionRiskPoll: () =>
      Effect.gen(function* () {
        observed.polls += 1;
        pollSawCycleInFlight.push(runtime.cycleInFlight === true);
        if (scanActive || externalBusy) observed.overlapWithScan = true;
        pollOffsetsMs.push(Date.now() - firstCycleDoneAt);
        yield* Effect.void;
      }),
    runScanCycle: () =>
      Effect.gen(function* () {
        observed.scans += 1;
        scanActive = true;
        if (observed.scans === 1) {
          firstCycleDoneAt = Date.now();
          if (options.externalBusyMs !== undefined) {
            const busyMs = options.externalBusyMs;
            setTimeout(() => {
              externalBusy = true;
              runtime.cycleInFlight = true;
              setTimeout(() => {
                runtime.cycleInFlight = false;
                externalBusy = false;
              }, busyMs);
            }, 20);
          }
        } else {
          runtime.shuttingDown = true;
        }
        scanActive = false;
      }),
  });
  await Effect.runPromise(
    Effect.provideService(runLiveProgramLifecycle(runtime), EntryPrepService, {
      prepareEntryTokens: () => Effect.succeed(undefined),
    }),
  );
  observed.finalCycleInFlight = runtime.cycleInFlight;
  return { ...observed, pollSawCycleInFlight, pollOffsetsMs };
}

describe("position risk watchdog — scheduler inter-cycle slicing", () => {
  it("runs the fast tick between cycles, skips while a cycle is in flight, and never overlaps a scan", async () => {
    const observed = await observeLifecycle({
      scanIntervalMs: 1_300,
      positionRiskPollMs: 50,
      heldPositions: 1,
      externalBusyMs: 120,
    });
    expect(observed.scans).toBe(2);
    expect(observed.polls).toBeGreaterThan(0);
    expect(observed.overlapWithScan).toBe(false);
    expect(observed.pollSawCycleInFlight.every(Boolean)).toBe(true);
    // External in-flight window holds the first poll until after the busy window.
    expect(observed.pollOffsetsMs[0]).toBeGreaterThanOrEqual(120);
    expect(observed.finalCycleInFlight).toBe(false);
  }, 10_000);

  it("skips the fast tick when no positions are held", async () => {
    const observed = await observeLifecycle({
      scanIntervalMs: 1_300,
      positionRiskPollMs: 50,
      heldPositions: 0,
    });
    expect(observed.scans).toBe(2);
    expect(observed.polls).toBe(0);
  }, 10_000);

  it("skips the fast tick when POSITION_RISK_POLL_MS=0", async () => {
    const observed = await observeLifecycle({
      scanIntervalMs: 1_300,
      positionRiskPollMs: 0,
      heldPositions: 1,
    });
    expect(observed.scans).toBe(2);
    expect(observed.polls).toBe(0);
  }, 10_000);
});
