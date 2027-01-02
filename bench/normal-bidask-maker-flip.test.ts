/**
 * Normal-lane Below-Spot SOL Bid -> Maker-Unwind Ask Flip lifecycle
 * (`positionMode: "normal-bidask"` + opt-in `MAKER_UNWIND_ENABLED`).
 *
 * Failure modes enumerated before the code:
 *  - an UNFILLED resting bid above its band is recentered onto spot (top-chase)
 *    or closed early by `[oor-above-profit-lock]`;
 *  - opt-in `[normal-bidask-runaway]` / `[normal-bidask-timebox]` fail to release
 *    an unfilled bid, or fire on a FILLED bid;
 *  - a FILLED bid that recovered above its band fails to lock the 100%-SOL win;
 *  - a FILLED `normal-bidask` bid dropping OOR-below is NOT relisted as an
 *    above-spot single-sided Ask BidAsk band when maker-unwind is enabled;
 *  - the Ask band is placed at/below the active bin (Ask-at-active), re-placed
 *    every cycle instead of held, or never cleared on bounce recovery / timeout;
 *  - timeout, loss-cap, or a severe downtrend break fails to force a taker EXIT;
 *  - claimed fees/rewards are ignored (or unclaimed fees double-counted) in the
 *    fee-included PnL, causing a false loss-cap exit or a missed hard breach;
 *  - an active maker-unwind window suppresses phase-1 sovereign EXITs
 *    (`[post-entry-security]`, `[position-loss-cap]`);
 *  - `MAKER_UNWIND_ENABLED=false` leaks any `[maker-unwind]` decision.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService } from "../engine/services.js";
import { SOL_MINT } from "../engine/constants.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import {
  evaluateMakerUnwindWiring,
  makerUnwindFactsForPosition,
  type MakerUnwindWiringFacts,
} from "../engine/cycle/live-maker-unwind-wiring.js";
import {
  NORMAL_BIDASK_POSITION_MODE,
  normalBidAskAboveRangeExitReason,
  shouldSkipGenericRebalanceForNormalBidAsk,
} from "../engine/normal-bidask-lifecycle.js";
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
let ownsBloodBinary = false;

beforeAll(() => {
  if (!HAS_BLOOD_TOOLCHAIN) return;
  // Reuse an explicitly prebuilt binary (local iteration) when present.
  const prebuilt = process.env.PRISM_BLOOD_BIN;
  if (prebuilt !== undefined && prebuilt.length > 0 && existsSync(prebuilt)) return;
  bloodBinaryDir = mkdtempSync(join(tmpdir(), "blood-normal-bidask-flip-"));
  const binary = join(bloodBinaryDir, "prism-blood-kernels");
  execFileSync("blood", ["build", "-o", binary], {
    cwd: BLOOD_PACKAGE_DIR,
    stdio: "pipe",
    timeout: 180_000,
  });
  previousBloodBin = process.env.PRISM_BLOOD_BIN;
  process.env.PRISM_BLOOD_BIN = binary;
  ownsBloodBinary = true;
}, 240_000);

afterAll(() => {
  if (!ownsBloodBinary) return;
  if (previousBloodBin === undefined) delete process.env.PRISM_BLOOD_BIN;
  else process.env.PRISM_BLOOD_BIN = previousBloodBin;
  if (bloodBinaryDir.length > 0) rmSync(bloodBinaryDir, { recursive: true, force: true });
});

const POOL = "NormalBidAskFlipPool1111111111111111111111111";
const POSITION_ID = "normal-bidask-flip-pos";
const MEME_TOKEN = "MemeNormalBidAskFlip1111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ACTIVE = 5_000;
const LOWER = 4_939;
const UPPER = 4_998;
const BIN_STEP = 100;
const OOR_BELOW = LOWER - 50;

// ─── Pure wiring facts + verdict tests ───────────────────────────────────────

function wiringFacts(overrides: Partial<MakerUnwindWiringFacts> = {}): MakerUnwindWiringFacts {
  return {
    enabled: true,
    widthBins: 4,
    timeoutMs: 1_800_000,
    maxLossPct: 0.05,
    poolAddress: POOL,
    positionId: POSITION_ID,
    lane: "normal",
    lowerBinId: LOWER,
    upperBinId: UPPER,
    activeBinId: OOR_BELOW,
    binStep: BIN_STEP,
    tokenXMint: MEME_TOKEN,
    stablecoinMints: new Set([USDC]),
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    maxPositionLossPct: 0.35,
    netDriftBins: -2,
    takerImpactBps: 50,
    baseFeeRateBps: 125,
    tremorArmed: false,
    relistGasCostUsd: 0.0045,
    relistGasCostKnown: true,
    unwindStartedAtMs: null,
    nowMs: 1_000_000,
    ...overrides,
  };
}

function normalBidAskPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ...makePosition({
      positionId: POSITION_ID,
      poolAddress: POOL,
      positionPubKey: null,
      depositedUsd: 100,
      currentValueUsd: 90,
      entryPriceUsd: 1,
      entryAmountXUsd: 0,
      entryAmountYUsd: 100,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0.5,
    }),
    positionMode: NORMAL_BIDASK_POSITION_MODE,
    activeBinId: ACTIVE,
    lowerBinId: LOWER,
    upperBinId: UPPER,
    oorCycleCount: 0,
    outOfRangeSince: Date.now() - 600_000,
    ...overrides,
  };
}

describe("makerUnwindFactsForPosition — normal-bidask facts", () => {
  function buildFacts(overrides: {
    readonly poolBaseFeePct?: number | null;
    readonly paperTrading?: boolean;
    readonly liveCycleSolPriceUsd?: number | null;
    readonly gasSol?: number;
  }) {
    const rt = asOwner<LiveProgramRuntime>({
      config: asOwner<AppConfig>({
        paperTrading: overrides.paperTrading ?? false,
        solPriceUsd: 150,
        makerUnwindEnabled: true,
        makerUnwindWidthBins: 4,
        makerUnwindTimeoutMs: 600_000,
        makerUnwindMaxLossPct: 0.05,
        stablecoinMints: new Set([USDC]),
        maxPositionLossPct: 0.35,
        singleSidedMaxPositionLossPct: 0.6,
        rebalanceGasCostSol: overrides.gasSol ?? 0.01,
        runnerSwapCostPct: 0.01,
        tremorExitMinDrops: 0,
      }),
      entrySolPriceUsd: null,
      liveCycleSolPriceUsd:
        overrides.liveCycleSolPriceUsd === undefined ? 100 : overrides.liveCycleSolPriceUsd,
      tremorTracker: { get: () => undefined },
      makerUnwindStartedAtMs: new Map([[POSITION_ID, 12_345]]),
    });
    const frame = asOwner<LivePoolFrame>({
      poolAddress: POOL,
      pool: makePool({
        address: POOL,
        tokenX: MEME_TOKEN,
        tokenY: SOL_MINT,
        activeBinId: OOR_BELOW,
        binStep: BIN_STEP,
        baseFeePct: overrides.poolBaseFeePct === undefined ? 0.25 : overrides.poolBaseFeePct,
      }),
      netDriftBins: -5,
    });
    return makerUnwindFactsForPosition(rt, frame, normalBidAskPosition(), 1_000_000);
  }

  it("populates every fact cleanly for a normal-bidask position (lane normal, gas + base fee)", () => {
    expect(buildFacts({})).toMatchObject({
      enabled: true,
      widthBins: 4,
      timeoutMs: 600_000,
      maxLossPct: 0.05,
      poolAddress: POOL,
      positionId: POSITION_ID,
      lane: "normal",
      lowerBinId: LOWER,
      upperBinId: UPPER,
      activeBinId: OOR_BELOW,
      binStep: BIN_STEP,
      tokenXMint: MEME_TOKEN,
      depositedUsd: 100,
      currentValueUsd: 90,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0.5,
      // single-sided-Y entry gets the dedicated single-sided loss cap.
      maxPositionLossPct: 0.6,
      netDriftBins: -5,
      takerImpactBps: 100,
      baseFeeRateBps: 25,
      tremorArmed: false,
      relistGasCostUsd: 1,
      relistGasCostKnown: true,
      unwindStartedAtMs: 12_345,
      nowMs: 1_000_000,
    });
  });

  it("falls back to the binStep model for missing or out-of-domain Data API baseFeePct", () => {
    expect(buildFacts({ poolBaseFeePct: null }).baseFeeRateBps).toBe(25 + BIN_STEP);
    // >= 100% is malformed data and must never inflate maker edge.
    expect(buildFacts({ poolBaseFeePct: 250 }).baseFeeRateBps).toBe(25 + BIN_STEP);
  });

  it("prices relist gas from the dynamic SOL price, never the paper fallback in live mode", () => {
    const liveUnknown = buildFacts({ paperTrading: false, liveCycleSolPriceUsd: null });
    expect(liveUnknown.relistGasCostKnown).toBe(false);
    expect(liveUnknown.relistGasCostUsd).toBe(0);
    const paperFallback = buildFacts({ paperTrading: true, liveCycleSolPriceUsd: null });
    expect(paperFallback.relistGasCostKnown).toBe(true);
    expect(paperFallback.relistGasCostUsd).toBe(1.5);
    const unknownGas = buildFacts({ gasSol: Number.NaN });
    expect(unknownGas.relistGasCostKnown).toBe(false);
  });
});

describe.skipIf(!HAS_BLOOD_TOOLCHAIN)(
  "evaluateMakerUnwindWiring — placement, hold, clear, timeout, loss-cap, downtrend",
  () => {
    it("is byte-identical default-off even for an OOR-below normal-bidask position", async () => {
      expect(await evaluateMakerUnwindWiring(wiringFacts({ enabled: false }))).toEqual({
        action: "disabled",
      });
    });

    it("places a single-sided above-spot Ask BidAsk band (newLowerBinId > activeBinId)", async () => {
      const verdict = await evaluateMakerUnwindWiring(wiringFacts());
      expect(verdict.action).toBe("place");
      if (verdict.action !== "place") return;
      expect(verdict.expectedEdgeBps).toBe(174);
      expect(verdict.decision.action).toBe("REBALANCE");
      expect(verdict.decision.positionId).toBe(POSITION_ID);
      expect(verdict.decision.reasoning).toContain("[maker-unwind]");
      expect(verdict.decision.reasoning).toContain("Ask BidAsk");
      expect(verdict.decision.rebalanceParams).toEqual({
        newLowerBinId: OOR_BELOW + 1,
        newUpperBinId: OOR_BELOW + 4,
        slippageBps: 50,
        strategySpec: "bidask",
        allowOutsideActiveBin: true,
      });
      expect(verdict.decision.rebalanceParams?.topUp).toBeUndefined();
      // Never Ask-at-active.
      expect(verdict.decision.rebalanceParams?.newLowerBinId).toBeGreaterThan(
        wiringFacts().activeBinId,
      );
    });

    it("refuses placement when relist gas cannot be priced (active window still stops)", async () => {
      expect(await evaluateMakerUnwindWiring(wiringFacts({ relistGasCostKnown: false }))).toEqual({
        action: "refused",
        reason: "invalid-input",
      });
      const timeout = await evaluateMakerUnwindWiring(
        wiringFacts({
          relistGasCostKnown: false,
          unwindStartedAtMs: 1_000_000 - 1_800_000,
        }),
      );
      expect(timeout.action).toBe("force-exit");
      if (timeout.action !== "force-exit") return;
      expect(timeout.reason).toBe("timeout");
      expect(timeout.decision.action).toBe("EXIT");
      expect(timeout.decision.confidence).toBe(1);
      expect(timeout.decision.reasoning).toContain("[maker-unwind-timeout]");
    });

    it("holds during an active Ask window without re-placing", async () => {
      const verdict = await evaluateMakerUnwindWiring(
        wiringFacts({ unwindStartedAtMs: 1_000_000 - 60_000 }),
      );
      expect(verdict.action).toBe("hold");
      if (verdict.action !== "hold") return;
      expect(verdict.remainingMs).toBe(1_740_000);
      expect(verdict.decision.action).toBe("HOLD");
      expect(verdict.decision.reasoning).toContain("[maker-unwind]");
      expect(verdict.decision.rebalanceParams).toBeUndefined();
    });

    it("clears the active window on bounce recovery in or above the Ask band", async () => {
      expect(
        await evaluateMakerUnwindWiring(
          wiringFacts({
            activeBinId: LOWER + 10,
            unwindStartedAtMs: 1_000_000 - 60_000,
          }),
        ),
      ).toEqual({ action: "clear" });
      expect(
        await evaluateMakerUnwindWiring(
          wiringFacts({
            activeBinId: UPPER + 2,
            unwindStartedAtMs: 1_000_000 - 60_000,
          }),
        ),
      ).toEqual({ action: "clear" });
    });

    it("forces a taker EXIT on timeout, loss-cap breach, or severe downtrend break", async () => {
      const timeout = await evaluateMakerUnwindWiring(
        wiringFacts({ unwindStartedAtMs: 1_000_000 - 1_800_000 }),
      );
      expect(timeout.action).toBe("force-exit");
      if (timeout.action === "force-exit") {
        expect(timeout.reason).toBe("timeout");
        expect(timeout.decision.action).toBe("EXIT");
        expect(timeout.decision.confidence).toBe(1);
        expect(timeout.decision.reasoning).toContain("[maker-unwind-timeout]");
      }

      const lossCap = await evaluateMakerUnwindWiring(
        wiringFacts({
          currentValueUsd: 94,
          unwindStartedAtMs: 1_000_000 - 60_000,
        }),
      );
      expect(lossCap.action).toBe("force-exit");
      if (lossCap.action === "force-exit") {
        expect(lossCap.reason).toBe("loss-cap");
        expect(lossCap.decision.reasoning).toContain("[maker-unwind-stop]");
      }

      const downtrend = await evaluateMakerUnwindWiring(
        wiringFacts({
          netDriftBins: -40,
          unwindStartedAtMs: 1_000_000 - 60_000,
        }),
      );
      expect(downtrend.action).toBe("force-exit");
      if (downtrend.action === "force-exit") {
        expect(downtrend.reason).toBe("downtrend-break");
        expect(downtrend.decision.reasoning).toContain("[maker-unwind-stop]");
      }

      expect(await evaluateMakerUnwindWiring(wiringFacts({ currentValueUsd: 94 }))).toEqual({
        action: "refused",
        reason: "loss-cap",
      });
      expect(await evaluateMakerUnwindWiring(wiringFacts({ netDriftBins: -40 }))).toEqual({
        action: "refused",
        reason: "downtrend-break",
      });
    });

    it("uses fee-included PnL: claimed fees/rewards prevent a false loss-cap exit", async () => {
      // Mark −6% alone breaches the 5% maker loss floor; $2 claimed fees lift
      // the fee-included PnL to −4%, so the active window holds instead.
      const feesOnly = await evaluateMakerUnwindWiring(
        wiringFacts({
          currentValueUsd: 94,
          cumulativeFeesClaimedUsd: 2,
          unwindStartedAtMs: 1_000_000 - 60_000,
        }),
      );
      expect(feesOnly.action).toBe("hold");
      const rewardsOnly = await evaluateMakerUnwindWiring(
        wiringFacts({
          currentValueUsd: 94,
          cumulativeRewardsClaimedUsd: 2,
          unwindStartedAtMs: 1_000_000 - 60_000,
        }),
      );
      expect(rewardsOnly.action).toBe("hold");
      const placement = await evaluateMakerUnwindWiring(
        wiringFacts({ currentValueUsd: 94, cumulativeFeesClaimedUsd: 2 }),
      );
      expect(placement.action).toBe("place");
    });

    it("still fires the hard loss cap when fee-included net PnL breaches maxLossPct", async () => {
      // −6% mark − $0 fees ≤ −5% maker floor -> taker exit.
      const hardBreach = await evaluateMakerUnwindWiring(
        wiringFacts({
          currentValueUsd: 94,
          cumulativeFeesClaimedUsd: 0,
          unwindStartedAtMs: 1_000_000 - 60_000,
        }),
      );
      expect(hardBreach.action).toBe("force-exit");
      if (hardBreach.action === "force-exit") expect(hardBreach.reason).toBe("loss-cap");
      // Exact boundary −5% (94 + 0.5 + 0.5) triggers the floor.
      const boundary = await evaluateMakerUnwindWiring(
        wiringFacts({
          currentValueUsd: 94,
          cumulativeFeesClaimedUsd: 0.5,
          cumulativeRewardsClaimedUsd: 0.5,
          unwindStartedAtMs: 1_000_000 - 60_000,
        }),
      );
      expect(boundary.action).toBe("force-exit");
      if (boundary.action === "force-exit") expect(boundary.reason).toBe("loss-cap");
      // The position-loss-cap flag overrides even a wider maker loss floor.
      const positionCap = await evaluateMakerUnwindWiring(
        wiringFacts({
          maxLossPct: 0.5,
          maxPositionLossPct: 0.35,
          currentValueUsd: 60,
          cumulativeFeesClaimedUsd: 5,
          unwindStartedAtMs: 1_000_000 - 60_000,
        }),
      );
      expect(positionCap.action).toBe("force-exit");
      if (positionCap.action === "force-exit") expect(positionCap.reason).toBe("loss-cap");
      const savedByFees = await evaluateMakerUnwindWiring(
        wiringFacts({
          maxLossPct: 0.5,
          maxPositionLossPct: 0.35,
          currentValueUsd: 60,
          cumulativeFeesClaimedUsd: 10,
          unwindStartedAtMs: 1_000_000 - 60_000,
        }),
      );
      expect(savedByFees.action).toBe("hold");
    });

    it("fails safe with NaN/negative-fee basis instead of leaking non-finite PnL", async () => {
      expect(
        await evaluateMakerUnwindWiring(
          wiringFacts({
            unwindStartedAtMs: 1_000_000 - 60_000,
            currentValueUsd: 94,
            cumulativeFeesClaimedUsd: -1,
          }),
        ),
      ).toEqual({ action: "clear" });
      expect(await evaluateMakerUnwindWiring(wiringFacts({ currentValueUsd: Number.NaN }))).toEqual(
        { action: "refused", reason: "invalid-input" },
      );
      expect(
        await evaluateMakerUnwindWiring(wiringFacts({ cumulativeFeesClaimedUsd: -1 })),
      ).toEqual({ action: "refused", reason: "invalid-input" });
    });
  },
);

// ─── Resting-bid lifecycle predicates (pure + live scan loop) ───────────────

interface CycleState {
  readonly pool: ReturnType<typeof makePool>;
  setBlacklisted: (value: boolean) => void;
}

interface BidAskCycleOptions {
  readonly makerUnwindEnabled?: boolean;
  readonly cycles?: number;
  readonly activeBinId?: number;
  readonly price?: number;
  readonly entryPrice?: number;
  readonly currentValueUsd?: number;
  readonly depositedUsd?: number;
  readonly feesClaimedUsd?: number;
  readonly rewardsClaimedUsd?: number;
  readonly entryAmountXUsd?: number;
  readonly entryAmountYUsd?: number;
  readonly timestamp?: number;
  readonly outOfRangeSince?: number;
  readonly config?: Partial<AppConfig>;
  /** Called after cycle N completes, before cycle N+1 starts. */
  readonly afterCycle?: (completedCycles: number, state: CycleState) => void;
}

function bidAskCyclePosition(
  options: BidAskCycleOptions,
  initialActiveBinId: number,
  entryPrice: number,
): PositionRecord {
  const depositedUsd = options.depositedUsd ?? 100;
  const currentValueUsd = options.currentValueUsd ?? 100;
  const seeded = makePosition({
    positionId: POSITION_ID,
    poolAddress: POOL,
    positionPubKey: null,
    depositedUsd,
    currentValueUsd,
    highestValueUsd: currentValueUsd,
    entryPriceUsd: entryPrice,
    entryAmountXUsd: options.entryAmountXUsd ?? 0,
    entryAmountYUsd: options.entryAmountYUsd ?? depositedUsd,
    cumulativeFeesClaimedUsd: options.feesClaimedUsd ?? 0,
    cumulativeRewardsClaimedUsd: options.rewardsClaimedUsd ?? 0,
    timestamp: options.timestamp ?? Date.now() - 60_000,
  });
  return {
    ...seeded,
    positionMode: NORMAL_BIDASK_POSITION_MODE,
    activeBinId: initialActiveBinId,
    lowerBinId: LOWER,
    upperBinId: UPPER,
    oorCycleCount: 0,
    outOfRangeSince: options.outOfRangeSince ?? Date.now() - 600_000,
  };
}

async function runNormalBidAskCycles(
  options: BidAskCycleOptions = {},
): Promise<ReadonlyArray<DecisionRow>> {
  const price = options.price ?? 1;
  const entryPrice = options.entryPrice ?? price;
  const initialActiveBinId = options.activeBinId ?? ACTIVE;
  const pool = makePool({
    address: POOL,
    tokenX: MEME_TOKEN,
    tokenY: SOL_MINT,
    tokenXSymbol: "MEME",
    tokenYSymbol: "SOL",
    tokenXPriceUsd: price,
    tokenYPriceUsd: 1,
    activeBinId: initialActiveBinId,
    binStep: BIN_STEP,
    currentPrice: price,
    tvlUsd: 100_000,
    fees24hUsd: 300,
    volume24hUsd: 30_000,
    baseFeePct: 0.25,
  });
  let blacklisted = false;
  const layer = makeTestLayer({
    adapter: makeAdapter({ [POOL]: pool }),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tokenXMint: MEME_TOKEN,
            tokenYMint: SOL_MINT,
            tokenXSymbol: "MEME",
            tokenYSymbol: "SOL",
            currentPrice: pool.currentPrice,
            tokenXPriceUsd: pool.currentPrice,
            tokenYPriceUsd: 1,
            baseFeePct: 0.25,
            isBlacklisted: blacklisted,
          }),
        ),
    },
    configOverrides: {
      watchlistPools: [POOL],
      paperTrading: true,
      scanIntervalMs: 150,
      minPoolTvlUsd: 1,
      minYieldExitAgeMs: 999_999_999_999,
      trailingStopConfirmCycles: 99,
      trailingStopPct: 0.99,
      rebalanceGasCostSol: 0.00003,
      makerUnwindEnabled: options.makerUnwindEnabled ?? false,
      makerUnwindWidthBins: 4,
      makerUnwindTimeoutMs: 1_800_000,
      makerUnwindMaxLossPct: 0.05,
      minRebalanceIntervalMs: 999_999_999_999,
      rebalanceGraceFloorMs: 999_999_999_999,
      oorGracePeriodCycles: 99,
      minRebalanceNetBenefitUsd: 0,
      ilProtectionEnabled: false,
      taExhaustionEnabled: false,
      taGateEnabled: false,
      takeProfitEnabled: false,
      maxPositionAgeMs: 0,
      feeStarvationAgeMs: 0,
      positionStaleReadMs: 0,
      positionStaleExitMs: 0,
      positionRiskPollMs: 0,
      volumeAuthThreshold: 0,
      entryVolumeAuthMin: 0,
      minBinUtilization: 0,
      tvlDropExitPct: 1,
      dustExitUsd: 1,
      singleSidedOorAboveExitEnabled: false,
      normalBidaskRunawayPct: 0,
      normalBidaskMaxHoldHours: 0,
      tremorExitMinDrops: 0,
      redistributionTriggerBins: 0,
      volatilityExitPriceBps: 10_000,
      ...options.config,
    },
  });
  const schedule = options.afterCycle;
  const targetCycles = options.cycles ?? 1;
  const seededPosition = bidAskCyclePosition(options, initialActiveBinId, entryPrice);
  const state: CycleState = {
    pool,
    setBlacklisted: (value: boolean) => {
      blacklisted = value;
    },
  };
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(seededPosition);
    let completed = 0;
    yield* runProgramCycle(program, {
      fallbackMs: 5_000,
      requireCycleComplete: true,
      until: () => {
        completed += 1;
        schedule?.(completed, state);
        return completed >= targetCycles;
      },
    });
    expect(completed).toBe(targetCycles);
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(400);
  });
  // SAFETY: the isolated test layer provides every service the program/test
  // effect reads, and DecisionRow is the audit-row subset asserted below.
  return (await Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  )) as ReadonlyArray<DecisionRow>;
}

function positionalDecisions(decisions: ReadonlyArray<DecisionRow>): ReadonlyArray<DecisionRow> {
  return decisions.filter((decision) => decision.positionId === POSITION_ID);
}

function rowsWithTag(
  decisions: ReadonlyArray<DecisionRow>,
  tag: string,
): ReadonlyArray<DecisionRow> {
  return decisions.filter((decision) => decision.reasoning.includes(tag));
}

describe("normal-bidask resting bid lifecycle predicates", () => {
  it("skips generic rebalance only while an unfilled normal-bidask bid sits above its band", () => {
    const pos = normalBidAskPosition();
    expect(shouldSkipGenericRebalanceForNormalBidAsk(pos, UPPER + 1)).toBe(true);
    expect(shouldSkipGenericRebalanceForNormalBidAsk(pos, UPPER)).toBe(false);
    expect(shouldSkipGenericRebalanceForNormalBidAsk(pos, LOWER - 1)).toBe(false);
    expect(
      shouldSkipGenericRebalanceForNormalBidAsk({ ...pos, positionMode: null }, UPPER + 1),
    ).toBe(false);
    expect(shouldSkipGenericRebalanceForNormalBidAsk(pos, Number.NaN)).toBe(false);
  });

  it("exempts an unfilled bid from [oor-above-profit-lock] but locks a filled bid", async () => {
    const config = {
      normalBidaskRunawayPct: 15,
      normalBidaskMaxHoldHours: 0,
      singleSidedOorAboveExitEnabled: true,
      oorGracePeriodMs: 300_000,
    };
    const unfilled = normalBidAskPosition({
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
    });
    expect(
      await normalBidAskAboveRangeExitReason({
        config,
        pos: unfilled,
        activeBinId: UPPER + 2,
        binStep: BIN_STEP,
        nowMs: Date.now(),
        everInRange: false,
      }),
    ).toBeNull();
    expect(
      await normalBidAskAboveRangeExitReason({
        config,
        pos: unfilled,
        activeBinId: UPPER + 15,
        binStep: BIN_STEP,
        nowMs: Date.now(),
        everInRange: false,
      }),
    ).toContain("[normal-bidask-runaway]");
    const filled = normalBidAskPosition({ cumulativeFeesClaimedUsd: 1 });
    expect(
      await normalBidAskAboveRangeExitReason({
        config,
        pos: filled,
        activeBinId: UPPER + 2,
        binStep: BIN_STEP,
        nowMs: Date.now(),
        everInRange: true,
      }),
    ).toContain("[oor-above-profit-lock]");
  });
});

// ─── Live scan-loop lifecycle (normal-bidask + maker-unwind) ────────────────

describe("normal-bidask live scan loop", () => {
  it("leaves an unfilled bid above its band resting (no chase, no premature lock)", async () => {
    const decisions = await runNormalBidAskCycles({
      activeBinId: UPPER + 2,
      feesClaimedUsd: 0,
      config: {
        singleSidedOorAboveExitEnabled: true,
        oorGracePeriodMs: 300_000,
        minRebalanceIntervalMs: 0,
        rebalanceGraceFloorMs: 0,
        oorGracePeriodCycles: 0,
      },
    });
    const rows = positionalDecisions(decisions);
    expect(rowsWithTag(rows, "[oor-above-profit-lock]")).toHaveLength(0);
    expect(rowsWithTag(rows, "[normal-bidask-runaway]")).toHaveLength(0);
    expect(rowsWithTag(rows, "[normal-bidask-timebox]")).toHaveLength(0);
    expect(rows.filter((decision) => decision.action === "REBALANCE")).toHaveLength(0);
    expect(rows.filter((decision) => decision.action === "EXIT")).toHaveLength(0);
  });

  it("EXITs an unfilled bid past the configured runaway rally", async () => {
    const decisions = await runNormalBidAskCycles({
      activeBinId: UPPER + 15,
      feesClaimedUsd: 0,
      config: {
        singleSidedOorAboveExitEnabled: true,
        oorGracePeriodMs: 300_000,
        normalBidaskRunawayPct: 15,
        minRebalanceIntervalMs: 0,
        rebalanceGraceFloorMs: 0,
        oorGracePeriodCycles: 0,
      },
    });
    const rows = rowsWithTag(positionalDecisions(decisions), "[normal-bidask-runaway]");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.action).toBe("EXIT");
    expect(rows[0]?.confidence).toBe(1);
  });

  it("EXITs an unfilled bid past the configured hold timebox", async () => {
    const decisions = await runNormalBidAskCycles({
      activeBinId: UPPER + 2,
      feesClaimedUsd: 0,
      timestamp: Date.now() - 7 * 3_600_000,
      config: {
        singleSidedOorAboveExitEnabled: true,
        oorGracePeriodMs: 300_000,
        normalBidaskMaxHoldHours: 6,
        minRebalanceIntervalMs: 0,
        rebalanceGraceFloorMs: 0,
        oorGracePeriodCycles: 0,
      },
    });
    const rows = rowsWithTag(positionalDecisions(decisions), "[normal-bidask-timebox]");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.action).toBe("EXIT");
    expect(rows[0]?.confidence).toBe(1);
  });

  it("never emits any [maker-unwind] decision while MAKER_UNWIND_ENABLED is false", async () => {
    const decisions = await runNormalBidAskCycles({
      activeBinId: OOR_BELOW,
      feesClaimedUsd: 0.5,
      entryAmountXUsd: 100,
      entryAmountYUsd: 0,
      makerUnwindEnabled: false,
    });
    expect(rowsWithTag(positionalDecisions(decisions), "[maker-unwind")).toHaveLength(0);
  });
});

describe.skipIf(!HAS_BLOOD_TOOLCHAIN)("normal-bidask live scan loop — filled bid", () => {
  it("locks the 100%-SOL win via [oor-above-profit-lock] when a filled bid recovers above band", async () => {
    const decisions = await runNormalBidAskCycles({
      activeBinId: UPPER + 2,
      feesClaimedUsd: 1,
      config: {
        singleSidedOorAboveExitEnabled: true,
        oorGracePeriodMs: 300_000,
        normalBidaskRunawayPct: 15,
        normalBidaskMaxHoldHours: 1,
        minRebalanceIntervalMs: 0,
        rebalanceGraceFloorMs: 0,
        oorGracePeriodCycles: 0,
      },
    });
    const lock = rowsWithTag(positionalDecisions(decisions), "[oor-above-profit-lock]");
    expect(lock.length).toBeGreaterThan(0);
    expect(lock[0]?.action).toBe("EXIT");
    expect(lock[0]?.confidence).toBe(1);
    expect(rowsWithTag(positionalDecisions(decisions), "[normal-bidask-runaway]")).toHaveLength(0);
    expect(rowsWithTag(positionalDecisions(decisions), "[normal-bidask-timebox]")).toHaveLength(0);
  });
});

describe.skipIf(!HAS_BLOOD_TOOLCHAIN)(
  "normal-bidask live scan loop — maker-unwind Ask flip",
  () => {
    function makerPlacements(decisions: ReadonlyArray<DecisionRow>) {
      return decisions.filter(
        (decision) =>
          decision.positionId === POSITION_ID &&
          decision.action === "REBALANCE" &&
          decision.reasoning.includes("[maker-unwind]"),
      );
    }

    it("relists a filled OOR-below bid as an above-spot single-sided Ask band and executes it", async () => {
      const decisions = await runNormalBidAskCycles({
        activeBinId: OOR_BELOW,
        feesClaimedUsd: 0.5,
        entryAmountXUsd: 100,
        entryAmountYUsd: 0,
        makerUnwindEnabled: true,
      });
      const placements = makerPlacements(decisions);
      expect(placements).toHaveLength(1);
      expect(placements[0]?.executed).toBe(true);
      expect(placements[0]?.reasoning).toContain("Ask BidAsk");
      expect(placements[0]?.reasoning).toContain(`[${OOR_BELOW + 1}, ${OOR_BELOW + 4}]`);
      expect(placements[0]?.confidence).toBeGreaterThanOrEqual(0.65);
    });

    it("holds an active Ask window instead of re-placing on the next cycle", async () => {
      const decisions = await runNormalBidAskCycles({
        cycles: 2,
        activeBinId: OOR_BELOW,
        feesClaimedUsd: 0.5,
        entryAmountXUsd: 100,
        entryAmountYUsd: 0,
        makerUnwindEnabled: true,
      });
      expect(makerPlacements(decisions)).toHaveLength(1);
      const holds = positionalDecisions(decisions).filter(
        (decision) =>
          decision.action === "HOLD" &&
          decision.reasoning.includes("[maker-unwind] Ask window active"),
      );
      expect(holds.length).toBeGreaterThan(0);
    });

    it("forces the taker EXIT on timeout and closes the position", async () => {
      const decisions = await runNormalBidAskCycles({
        cycles: 2,
        activeBinId: OOR_BELOW,
        feesClaimedUsd: 0.5,
        entryAmountXUsd: 100,
        entryAmountYUsd: 0,
        makerUnwindEnabled: true,
        config: { makerUnwindTimeoutMs: 1 },
      });
      expect(makerPlacements(decisions)).toHaveLength(1);
      const timeout = positionalDecisions(decisions).find(
        (decision) =>
          decision.action === "EXIT" && decision.reasoning.includes("[maker-unwind-timeout]"),
      );
      expect(timeout).toBeDefined();
      expect(timeout?.confidence).toBe(1);
      expect(timeout?.executed).toBe(true);
    });

    it("clears the active window on bounce recovery and re-places only on a fresh OOR-below", async () => {
      const decisions = await runNormalBidAskCycles({
        cycles: 3,
        activeBinId: OOR_BELOW,
        feesClaimedUsd: 0.5,
        entryAmountXUsd: 100,
        entryAmountYUsd: 0,
        makerUnwindEnabled: true,
        config: { makerUnwindTimeoutMs: 1 },
        afterCycle: (completed, state) => {
          if (completed === 1) state.pool.activeBinId = OOR_BELOW + 2; // bounce into the Ask band
          if (completed === 2) state.pool.activeBinId = OOR_BELOW; // drop below again
        },
      });
      const rows = positionalDecisions(decisions);
      expect(makerPlacements(decisions)).toHaveLength(2);
      expect(rowsWithTag(rows, "[maker-unwind-timeout]")).toHaveLength(0);
      expect(rowsWithTag(rows, "[maker-unwind-stop]")).toHaveLength(0);
    });

    it("lets a phase-1 [post-entry-security] EXIT override an active maker-unwind Ask window", async () => {
      const decisions = await runNormalBidAskCycles({
        cycles: 2,
        activeBinId: OOR_BELOW,
        feesClaimedUsd: 0.5,
        entryAmountXUsd: 100,
        entryAmountYUsd: 0,
        makerUnwindEnabled: true,
        afterCycle: (completed, state) => {
          if (completed === 1) state.setBlacklisted(true);
        },
      });
      expect(makerPlacements(decisions)).toHaveLength(1);
      const securityExit = positionalDecisions(decisions).find(
        (decision) =>
          decision.action === "EXIT" && decision.reasoning.includes("[post-entry-security]"),
      );
      expect(securityExit).toBeDefined();
      expect(securityExit?.confidence).toBe(1);
      expect(securityExit?.executed).toBe(true);
      const rows = positionalDecisions(decisions);
      expect(rowsWithTag(rows, "[maker-unwind-timeout]")).toHaveLength(0);
      expect(rowsWithTag(rows, "[maker-unwind-stop]")).toHaveLength(0);
    });

    it("lets phase-1 [position-loss-cap] override an active maker-unwind Ask window", async () => {
      const decisions = await runNormalBidAskCycles({
        cycles: 2,
        activeBinId: OOR_BELOW,
        feesClaimedUsd: 0.5,
        entryAmountXUsd: 100,
        entryAmountYUsd: 0,
        makerUnwindEnabled: true,
        config: { makerUnwindMaxLossPct: 0.9 },
        afterCycle: (completed, state) => {
          if (completed === 1) state.pool.currentPrice = 0.2;
        },
      });
      expect(makerPlacements(decisions)).toHaveLength(1);
      const lossCap = positionalDecisions(decisions).find(
        (decision) =>
          decision.action === "EXIT" && decision.reasoning.includes("[position-loss-cap]"),
      );
      expect(lossCap).toBeDefined();
      expect(lossCap?.confidence).toBe(1);
      expect(rowsWithTag(positionalDecisions(decisions), "[maker-unwind-stop]")).toHaveLength(0);
      expect(rowsWithTag(positionalDecisions(decisions), "[maker-unwind-timeout]")).toHaveLength(0);
    });
  },
);
