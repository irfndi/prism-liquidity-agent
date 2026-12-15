/**
 * SCAN_CYCLE_BUDGET_MS program-loop integration.
 *
 * Catches: (1) the budget skip starving a held position's EXIT when the
 * candidate tail overruns, (2) a new pool being evaluated (or fetched) after
 * the budget is spent, (3) the cycle-complete log losing `budgetSkipped`, and
 * (4) skipped new pools counting as missing core data (a fully skipped cycle
 * must not arm the core_data_unavailable safety pause).
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { Effect, Fiber } from "effect";
import { program } from "../engine/program.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  AuditService,
  DbService,
  type AdapterApi,
  type DecisionRecord,
} from "../engine/services.js";
import type { PoolSnapshot } from "../engine/types.js";
import {
  makeAdapter,
  makeBinArray,
  makePosition,
  makePool,
  makeTestLayer,
  asOwner,
} from "./helpers.js";

const HELD_POOL = "PoolCycleBudgetHeld11111111111111111111111";
const NEW_POOL_A = "PoolCycleBudgetNewA111111111111111111111111";
const NEW_POOL_B = "PoolCycleBudgetNewB111111111111111111111111";
const DENOM_POOL_A = "PoolCycleBudgetDenA111111111111111111111111";
const DENOM_POOL_B = "PoolCycleBudgetDenB111111111111111111111111";
const WALLET = "WalletCycleBudget1111111111111111111111111111";

interface CycleCompletePayload {
  readonly budgetSkipped?: number;
  readonly scanned?: number;
  readonly failed?: number;
}

function cycleCompletePayload(args: ReadonlyArray<unknown>): CycleCompletePayload | null {
  if (args[0] !== "Scan cycle complete") return null;
  const raw = args[1];
  if (Object.prototype.toString.call(raw) !== "[object Object]") return null;
  // SAFETY: program.ts logs "Scan cycle complete" with a plain object payload as arg 1.
  return raw as CycleCompletePayload;
}

function previousSnapshot(poolAddress: string): PoolSnapshot {
  return {
    poolAddress,
    timestamp: Date.now() - 600_000,
    activeBinId: 5000,
    tvlUsd: 100_000,
    volume24hUsd: 30_000,
    fees24hUsd: 300,
    apr: 60,
    currentPrice: 150,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    binArray: makeBinArray(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SCAN_CYCLE_BUDGET_MS program loop integration", () => {
  it("runs the held pool's EXIT past the budget, skips new pools, and reports budgetSkipped", async () => {
    const evaluated: string[] = [];
    const logs: Array<ReadonlyArray<unknown>> = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const baseAdapter = makeAdapter({
      [HELD_POOL]: makePool({ address: HELD_POOL, tvlUsd: 60_000 }),
      [NEW_POOL_A]: makePool({ address: NEW_POOL_A }),
      [NEW_POOL_B]: makePool({ address: NEW_POOL_B }),
    });
    const adapter: AdapterApi = {
      ...baseAdapter,
      getPoolState: (addr: string) =>
        Effect.suspend(() => {
          evaluated.push(addr);
          // The held pool's evaluation consumes 15ms — well past the 1ms
          // cycle budget — so the remaining NEW tail must be skipped.
          return Effect.sleep(addr === HELD_POOL ? 15 : 0).pipe(
            Effect.flatMap(() => baseAdapter.getPoolState(addr)),
          );
        }),
    };
    const layer = makeTestLayer({
      adapter,
      configOverrides: {
        watchlistPools: [NEW_POOL_A, NEW_POOL_B],
        tvlDropExitPct: 0.3,
        scanCycleBudgetMs: 1,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({ poolAddress: HELD_POOL, depositedUsd: 1_000, currentValueUsd: 1_000 }),
      );
      yield* db.saveSnapshot(previousSnapshot(HELD_POOL));
      yield* Effect.raceFirst(program, Effect.sleep(1_200));
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(100);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRecord>, Error, never>>(
        Effect.provide(test, layer),
      ),
    );

    infoSpy.mockRestore();
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();

    // Held pool's protective EXIT was not starved by the budget.
    const heldExit = decisions.find(
      (d) =>
        d.poolAddress === HELD_POOL && d.action === "EXIT" && d.reasoning.includes("TVL dropped"),
    );
    expect(heldExit, "held pool TVL-drop EXIT must execute past the budget").toBeDefined();
    expect(heldExit!.executed).toBe(true);

    // New pools were skipped before any evaluation/fetch.
    expect(evaluated).toContain(HELD_POOL);
    expect(evaluated).not.toContain(NEW_POOL_A);
    expect(evaluated).not.toContain(NEW_POOL_B);
    expect(
      decisions.some((d) => d.poolAddress === NEW_POOL_A || d.poolAddress === NEW_POOL_B),
    ).toBe(false);

    // Cycle-complete log reports the skipped count and the scanned leaf.
    const complete = logs.map(cycleCompletePayload).find((payload) => payload !== null);
    expect(complete, "expected a Scan cycle complete log").toBeDefined();
    expect(complete?.budgetSkipped).toBe(2);
    expect(complete?.scanned).toBe(1);
    expect(complete?.failed).toBe(0);
  }, 15_000);

  it("excludes skipped pools from core-data accounting (no core_data_unavailable pause after skipped cycles)", async () => {
    const evaluated: string[] = [];
    const logs: Array<ReadonlyArray<unknown>> = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const baseAdapter = makeAdapter({
      [DENOM_POOL_A]: makePool({ address: DENOM_POOL_A }),
      [DENOM_POOL_B]: makePool({ address: DENOM_POOL_B }),
    });
    const adapter: AdapterApi = {
      ...baseAdapter,
      hasWallet: () => true,
      getWalletAddress: () => WALLET,
      getWalletHoldings: () => Effect.succeed(new Map()),
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
      // Consume the 1ms cycle budget BEFORE the pool loop (cycle.startedAt is
      // already stamped), forcing a fully skipped cycle every time.
      getTokenPrices: () => Effect.sleep(20).pipe(Effect.as({ [SOL_MINT]: 150 })),
      getPoolState: (addr: string) =>
        Effect.suspend(() => {
          evaluated.push(addr);
          return baseAdapter.getPoolState(addr);
        }),
    };
    const layer = makeTestLayer({
      adapter,
      configOverrides: {
        watchlistPools: [DENOM_POOL_A, DENOM_POOL_B],
        paperTrading: false,
        autonomousTokenMode: "canary",
        scanIntervalMs: 120,
        scanCycleBudgetMs: 1,
      },
    });

    const test = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(program);
      const deadline = Date.now() + 5_000;
      // Wait for the two completed cycles deterministically; coverage runs are
      // slower than the 120ms scan interval and a fixed sleep flaked.
      while (Date.now() < deadline) {
        const completes = logs
          .map(cycleCompletePayload)
          .filter((payload): payload is CycleCompletePayload => payload !== null).length;
        if (completes >= 2) break;
        yield* Effect.sleep(25);
      }
      yield* Fiber.interrupt(fiber);
      const db = yield* DbService;
      const pause = yield* db
        .getSafetyPause(WALLET, "primary")
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { pause };
    });
    const { pause } = await Effect.runPromise(
      asOwner<
        Effect.Effect<{ pause: { reason: string; resolvedAt: number | null } | null }, Error, never>
      >(Effect.provide(test, layer)),
    );

    infoSpy.mockRestore();
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();

    // At least two cycles ran (threshold for core_data_unavailable is 2), and
    // every cycle skipped both pools without touching them.
    const completes = logs
      .map(cycleCompletePayload)
      .filter((payload): payload is CycleCompletePayload => payload !== null);
    expect(completes.length, "expected ≥2 completed cycles").toBeGreaterThanOrEqual(2);
    for (const payload of completes) {
      expect(payload.budgetSkipped).toBe(2);
      expect(payload.scanned).toBe(0);
    }
    expect(evaluated).toEqual([]);
    expect(pause?.reason).not.toBe("core_data_unavailable");
  }, 15_000);
});
