/**
 * Opt-in normal-lane maker-unwind wiring (`MAKER_UNWIND_ENABLED`, default
 * OFF): live + paper dispatch, active-window hold, taker fallbacks, and EXIT
 * sovereignty over an active window.
 *
 * Failure modes enumerated before the code:
 *  - the default-off config still routes an OOR-below position through the
 *    maker-unwind path (or leaks `[maker-unwind]` audit rows);
 *  - enabled does not emit the 1-sided Ask BidAsk band at
 *    `[active+1, active+width]`, loses `allowOutsideActiveBin`, or fails to
 *    stamp the in-process window;
 *  - an active window re-places every cycle instead of holding;
 *  - a timeout / loss floor / downtrend break fails to force the taker exit;
 *  - a hard `[position-loss-cap]` / `[tremor-exit]` loses to an active window;
 *  - quote-X, a small ticket, a downtrend, or a launch-lane position is
 *    admitted;
 *  - recovery in/above range leaves a stale window tracked.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  evaluateMakerUnwindWiring,
  type MakerUnwindWiringFacts,
} from "../engine/cycle/live-rebalance-evaluation.js";
import type { AppConfig } from "../engine/config-service.js";
import type { AgentDecision } from "../engine/types.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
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
  bloodBinaryDir = mkdtempSync(join(tmpdir(), "blood-maker-unwind-"));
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

const POOL = "PoolLiveMakerUnwind11111111111111111111111111";
const POSITION_ID = "paper-maker-unwind";
const MEME_TOKEN = "MemeTokenMakerUnwind11111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function facts(overrides: Partial<MakerUnwindWiringFacts> = {}): MakerUnwindWiringFacts {
  return {
    enabled: true,
    widthBins: 4,
    timeoutMs: 1_800_000,
    maxLossPct: 0.05,
    poolAddress: POOL,
    positionId: POSITION_ID,
    lane: "normal",
    // Filled out-of-range BELOW: the band sits ABOVE the active bin.
    lowerBinId: 5001,
    upperBinId: 5010,
    activeBinId: 5000,
    binStep: 10,
    tokenXMint: MEME_TOKEN,
    stablecoinMints: new Set([USDC]),
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    maxPositionLossPct: 0.35,
    netDriftBins: -2,
    takerImpactBps: 50,
    baseFeeRateBps: 35,
    tremorArmed: false,
    relistGasCostUsd: 0.005,
    relistGasCostKnown: true,
    unwindStartedAtMs: null,
    nowMs: 1_000_000,
    ...overrides,
  };
}

function rebalanceDecision(
  verdict: Awaited<ReturnType<typeof evaluateMakerUnwindWiring>>,
): AgentDecision {
  if (verdict.action !== "place") throw new Error(`expected place, got ${verdict.action}`);
  return verdict.decision;
}

describe.skipIf(!HAS_BLOOD_TOOLCHAIN)("evaluateMakerUnwindWiring — opt-in defaults", () => {
  it("is inert while disabled, even for an otherwise-eligible OOR-below position", async () => {
    expect(await evaluateMakerUnwindWiring(facts({ enabled: false }))).toEqual({
      action: "disabled",
    });
  });

  it("is inert while disabled even with an active window", async () => {
    const verdict = await evaluateMakerUnwindWiring(
      facts({ enabled: false, unwindStartedAtMs: 1_000_000 - 10_000 }),
    );
    expect(verdict).toEqual({ action: "disabled" });
  });
});

describe.skipIf(!HAS_BLOOD_TOOLCHAIN)("evaluateMakerUnwindWiring — placement geometry", () => {
  it("places a 1-sided Ask BidAsk band strictly above the active bin", async () => {
    const verdict = await evaluateMakerUnwindWiring(facts());
    expect(verdict.action).toBe("place");
    const decision = rebalanceDecision(verdict);
    expect(decision.action).toBe("REBALANCE");
    expect(decision.positionId).toBe(POSITION_ID);
    expect(decision.reasoning).toContain("[maker-unwind]");
    expect(decision.rebalanceParams).toEqual({
      newLowerBinId: 5001,
      newUpperBinId: 5004,
      slippageBps: 50,
      strategySpec: "bidask",
      allowOutsideActiveBin: true,
    });
    // No fresh capital: the relist redeposits the position's own Token X.
    expect(decision.rebalanceParams?.topUp).toBeUndefined();
    if (verdict.action === "place") expect(verdict.expectedEdgeBps).toBe(84);
  });

  it("honors a wider configured band", async () => {
    const decision = rebalanceDecision(
      await evaluateMakerUnwindWiring(facts({ widthBins: 6, activeBinId: 42 })),
    );
    expect(decision.rebalanceParams?.newLowerBinId).toBe(43);
    expect(decision.rebalanceParams?.newUpperBinId).toBe(48);
  });

  it("refuses a launch-lane position", async () => {
    expect(await evaluateMakerUnwindWiring(facts({ lane: "launch" }))).toEqual({
      action: "refused",
      reason: "launch-lane",
    });
  });

  it("refuses a quote/stable/SOL Token X leg", async () => {
    const verdict = await evaluateMakerUnwindWiring(facts({ tokenXMint: SOL_MINT }));
    expect(verdict).toEqual({ action: "refused", reason: "quote-leg-x" });
  });

  it("refuses an in-range or above-range position", async () => {
    expect(await evaluateMakerUnwindWiring(facts({ activeBinId: 5005 }))).toEqual({
      action: "refused",
      reason: "not-oor-below",
    });
    expect(await evaluateMakerUnwindWiring(facts({ activeBinId: 5011 }))).toEqual({
      action: "refused",
      reason: "not-oor-below",
    });
  });

  it("refuses a tiny ticket whose relist gas exceeds the maker edge", async () => {
    const verdict = await evaluateMakerUnwindWiring(
      facts({
        depositedUsd: 0.5,
        currentValueUsd: 0.5,
        relistGasCostUsd: 0.02,
      }),
    );
    expect(verdict).toEqual({ action: "refused", reason: "unprofitable-vs-gas" });
  });

  it("refuses placement while the position's tremor memory is armed", async () => {
    expect(await evaluateMakerUnwindWiring(facts({ tremorArmed: true }))).toEqual({
      action: "refused",
      reason: "tremor-armed",
    });
  });

  it("refuses placement when the relist gas cannot be priced", async () => {
    expect(await evaluateMakerUnwindWiring(facts({ relistGasCostKnown: false }))).toEqual({
      action: "refused",
      reason: "invalid-input",
    });
  });
});

describe.skipIf(!HAS_BLOOD_TOOLCHAIN)("evaluateMakerUnwindWiring — active window", () => {
  it("holds an active window instead of re-placing", async () => {
    const verdict = await evaluateMakerUnwindWiring(
      facts({ unwindStartedAtMs: 1_000_000 - 60_000 }),
    );
    expect(verdict.action).toBe("hold");
    if (verdict.action !== "hold") return;
    expect(verdict.remainingMs).toBe(1_740_000);
    expect(verdict.decision.action).toBe("HOLD");
    expect(verdict.decision.reasoning).toContain("[maker-unwind]");
    expect(verdict.decision.rebalanceParams).toBeUndefined();
  });

  it("forces the taker exit on timeout", async () => {
    const verdict = await evaluateMakerUnwindWiring(
      facts({ unwindStartedAtMs: 1_000_000 - 1_800_000 }),
    );
    expect(verdict.action).toBe("force-exit");
    if (verdict.action !== "force-exit") return;
    expect(verdict.reason).toBe("timeout");
    expect(verdict.decision.action).toBe("EXIT");
    expect(verdict.decision.confidence).toBe(1);
    expect(verdict.decision.reasoning).toContain("[maker-unwind-timeout]");
  });

  it("forces the taker exit on the loss floor", async () => {
    const verdict = await evaluateMakerUnwindWiring(
      facts({ currentValueUsd: 94, unwindStartedAtMs: 1_000_000 - 60_000 }),
    );
    expect(verdict.action).toBe("force-exit");
    if (verdict.action !== "force-exit") return;
    expect(verdict.reason).toBe("loss-cap");
    expect(verdict.decision.reasoning).toContain("[maker-unwind-stop]");
  });

  it("forces the taker exit on a downtrend break", async () => {
    const verdict = await evaluateMakerUnwindWiring(
      facts({ netDriftBins: -40, unwindStartedAtMs: 1_000_000 - 60_000 }),
    );
    expect(verdict.action).toBe("force-exit");
    if (verdict.action !== "force-exit") return;
    expect(verdict.reason).toBe("downtrend-break");
    expect(verdict.decision.reasoning).toContain("[maker-unwind-stop]");
  });

  it("clears the window on recovery in/above range", async () => {
    expect(
      await evaluateMakerUnwindWiring(facts({ activeBinId: 5005, unwindStartedAtMs: 999_000 })),
    ).toEqual({ action: "clear" });
    expect(
      await evaluateMakerUnwindWiring(facts({ activeBinId: 5015, unwindStartedAtMs: 999_000 })),
    ).toEqual({ action: "clear" });
  });

  it("places only after the loss floor and downtrend checks pass", async () => {
    expect(await evaluateMakerUnwindWiring(facts({ currentValueUsd: 94 }))).toEqual({
      action: "refused",
      reason: "loss-cap",
    });
    expect(await evaluateMakerUnwindWiring(facts({ netDriftBins: -40 }))).toEqual({
      action: "refused",
      reason: "downtrend-break",
    });
  });
});

// ─── End-to-end program wiring (paper execution) ────────────────────────────

interface MakerUnwindCycleOptions {
  readonly enabled: boolean;
  readonly price?: number;
  /** Entry price stamped on the seeded position (default 1). */
  readonly entryPrice?: number;
  readonly cycles?: number;
  readonly config?: Partial<AppConfig>;
  /** Price at each cycle boundary (index 0 is the price for cycle 1). */
  readonly priceSchedule?: ReadonlyArray<number>;
}

async function runMakerUnwindCycles(
  options: MakerUnwindCycleOptions,
): Promise<ReadonlyArray<DecisionRow>> {
  const price = options.price ?? 1;
  const entryPrice = options.entryPrice ?? 1;
  const pool = makePool({
    address: POOL,
    tokenX: MEME_TOKEN,
    tokenXSymbol: "MEME",
    tokenY: USDC,
    tokenYSymbol: "USDC",
    tokenXPriceUsd: price,
    tokenYPriceUsd: 1,
    activeBinId: 5000,
    binStep: 10,
    currentPrice: price,
    tvlUsd: 100_000,
    fees24hUsd: 300,
    volume24hUsd: 30_000,
  });
  const layer = makeTestLayer({
    adapter: makeAdapter({ [POOL]: pool }),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tokenXMint: MEME_TOKEN,
            tokenYMint: USDC,
            currentPrice: pool.currentPrice,
          }),
        ),
    },
    configOverrides: {
      watchlistPools: [POOL],
      paperTrading: true,
      scanIntervalMs: 200,
      minPoolTvlUsd: 1,
      // Isolate the maker-unwind wiring from the slower economic exits.
      minYieldExitAgeMs: 999_999_999_999,
      trailingStopConfirmCycles: 99,
      // Production default relist gas (the bench fixture pins the legacy $1.50).
      rebalanceGasCostSol: 0.00003,
      makerUnwindEnabled: options.enabled,
      makerUnwindWidthBins: 4,
      ...options.config,
    },
  });
  const schedule = options.priceSchedule;
  const targetCycles = options.cycles ?? 1;
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    // makePosition pins its range/counter defaults after the caller's
    // overrides, so the fixture restates them explicitly (as the watchdog
    // suite does): a filled-out-of-range BELOW band above the active bin.
    const seeded = makePosition({
      positionId: POSITION_ID,
      poolAddress: POOL,
      positionPubKey: null,
      depositedUsd: 100,
      currentValueUsd: 100,
      highestValueUsd: 100,
      entryPriceUsd: entryPrice,
      entryAmountXUsd: 50,
      entryAmountYUsd: 50,
      timestamp: Date.now() - 60_000,
    });
    yield* db.savePosition({
      ...seeded,
      activeBinId: 5000,
      lowerBinId: 5001,
      upperBinId: 5010,
      oorCycleCount: 0,
      outOfRangeSince: Date.now() - 60_000,
    });
    let completed = 0;
    yield* runProgramCycle(program, {
      fallbackMs: 5_000,
      until: () => {
        completed += 1;
        if (schedule !== undefined) {
          const next = schedule[completed];
          if (next !== undefined) pool.currentPrice = next;
        }
        return completed >= targetCycles;
      },
    });
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(300);
  });
  // SAFETY: the isolated test layer provides every service the program/test
  // effect reads, and DecisionRow is the audit-row subset asserted below.
  return (await Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  )) as ReadonlyArray<DecisionRow>;
}

function makerUnwindDecisions(decisions: ReadonlyArray<DecisionRow>): ReadonlyArray<DecisionRow> {
  return decisions.filter(
    (decision) =>
      decision.positionId === POSITION_ID && decision.reasoning.includes("[maker-unwind"),
  );
}

describe("live maker-unwind wiring — default OFF", () => {
  it("emits no maker-unwind decision for an OOR-below position", async () => {
    const decisions = await runMakerUnwindCycles({ enabled: false });
    expect(makerUnwindDecisions(decisions)).toHaveLength(0);
  }, 20_000);
});

describe.skipIf(!HAS_BLOOD_TOOLCHAIN)("live maker-unwind wiring — enabled placement", () => {
  it("dispatches the single-sided Ask BidAsk REBALANCE and executes it", async () => {
    const decisions = await runMakerUnwindCycles({ enabled: true });
    const rebalances = decisions.filter(
      (decision) =>
        decision.positionId === POSITION_ID &&
        decision.action === "REBALANCE" &&
        decision.reasoning.includes("[maker-unwind]"),
    );
    expect(rebalances).toHaveLength(1);
    expect(rebalances[0]!.executed).toBe(true);
    expect(rebalances[0]!.confidence).toBeGreaterThanOrEqual(0.65);
    expect(rebalances[0]!.reasoning).toContain("BidAsk");
    expect(rebalances[0]!.reasoning).toContain("[5001, 5004]");
  }, 20_000);

  it.skipIf(!HAS_BLOOD_TOOLCHAIN)(
    "refuses placement while the position's tremor memory is armed",
    async () => {
      // A severe −15% dip arms tremor in phase 1; the maker-unwind placement
      // must refuse (the tremor exit owns a flashing-knife position), so no Ask
      // relist is dispatched even though the loss floor would allow it.
      const decisions = await runMakerUnwindCycles({
        enabled: true,
        price: 0.85,
        entryPrice: 1,
        config: { makerUnwindMaxLossPct: 0.5, tremorExitMinDrops: 2 },
      });
      expect(makerUnwindDecisions(decisions)).toHaveLength(0);
    },
    20_000,
  );

  it("holds an active window, then forces the taker exit on timeout", async () => {
    const decisions = await runMakerUnwindCycles({
      enabled: true,
      cycles: 2,
      config: { makerUnwindTimeoutMs: 1 },
    });
    const placement = decisions.find(
      (decision) =>
        decision.positionId === POSITION_ID &&
        decision.action === "REBALANCE" &&
        decision.reasoning.includes("[maker-unwind]"),
    );
    expect(placement, "cycle 1 must place the Ask band").toBeDefined();
    const exit = decisions.find(
      (decision) =>
        decision.positionId === POSITION_ID &&
        decision.action === "EXIT" &&
        decision.reasoning.includes("[maker-unwind-timeout]"),
    );
    expect(exit, "cycle 2 must force the timeout taker exit").toBeDefined();
    expect(exit?.confidence).toBe(1);
    expect(exit?.executed).toBe(true);
  }, 20_000);
});

describe("live maker-unwind wiring — EXIT sovereignty", () => {
  it("lets [position-loss-cap] override the maker-unwind path", async () => {
    // A deeply underwater OOR-below position is maker-unwind-eligible in
    // shape, but the hard loss cap must fire first and no window is placed.
    const decisions = await runMakerUnwindCycles({
      enabled: true,
      price: 0.2,
      entryPrice: 1,
      config: { makerUnwindMaxLossPct: 0.9 },
    });
    const lossCap = decisions.find(
      (decision) =>
        decision.positionId === POSITION_ID &&
        decision.action === "EXIT" &&
        decision.reasoning.includes("[position-loss-cap]"),
    );
    expect(lossCap, "loss cap must own the decision").toBeDefined();
    expect(makerUnwindDecisions(decisions)).toHaveLength(0);
  }, 20_000);

  it.skipIf(!HAS_BLOOD_TOOLCHAIN)(
    "lets [tremor-exit] override an active maker-unwind window",
    async () => {
      // Cycle 1 places the Ask band at price 1.0; the severe dip to 0.85 arms
      // tremor, and the bounce to 0.98 fires [tremor-exit] — never a maker stop.
      const decisions = await runMakerUnwindCycles({
        enabled: true,
        price: 1,
        cycles: 3,
        priceSchedule: [1, 0.85, 0.98],
        config: { makerUnwindMaxLossPct: 0.2, tremorExitMinDrops: 2 },
      });
      const placement = decisions.find(
        (decision) =>
          decision.positionId === POSITION_ID &&
          decision.action === "REBALANCE" &&
          decision.reasoning.includes("[maker-unwind]"),
      );
      expect(placement, "cycle 1 must place the Ask band").toBeDefined();
      const tremorExit = decisions.find(
        (decision) =>
          decision.positionId === POSITION_ID &&
          decision.action === "EXIT" &&
          decision.reasoning.includes("[tremor-exit]"),
      );
      expect(tremorExit, "tremor must win over the active window").toBeDefined();
      expect(
        decisions.some(
          (decision) =>
            decision.positionId === POSITION_ID &&
            decision.reasoning.includes("[maker-unwind-stop]"),
        ),
      ).toBe(false);
    },
    30_000,
  );
});
