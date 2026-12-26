/**
 * The derived compound gate (#594).
 *
 * A claimed fee dollar re-deployed into its own pool earns that position's
 * measured fee rate and carries its measured mark drift, so re-deploying is
 * only rational when the two sum positive. These tests plant the cases that
 * the fee floor could never catch — a big accrued balance on a losing pool, and
 * a positive fee rate whose exposure nobody measured — and one wiring case: with
 * compounding off and `FEE_DESTINATION=compound`, a claim must be CONVERTED, not
 * left in the wallet as the stranded token balance the issue found.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { evaluateCompoundYieldGate } from "../engine/compound-yield-gate.js";
import { measuredFeeRateUsdPerMs } from "../engine/derived-money-path.js";
import { program } from "../engine/program.js";
import {
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  asOwner,
  runProgramCycle,
} from "./helpers.js";
import { DbService } from "../engine/services.js";
import type { AppConfig } from "../engine/config-service.js";

const POOL = "CompoundGatePool1111111111111111111111111111111";
const POS_ID = "compound-gate-pos";
const HOUR_MS = 3_600_000;

/** $100 deployed, fee rate given in %/h of deployed, mark given in USD. */
function gate(input: {
  feePctPerHour: number;
  currentValueUsd: number;
  ageMs?: number;
  valueMarkKnown?: boolean;
  feeRateUsdPerMs?: number | null;
}) {
  return evaluateCompoundYieldGate({
    feeRateUsdPerMs:
      input.feeRateUsdPerMs === undefined
        ? ((input.feePctPerHour / 100) * 100) / HOUR_MS
        : input.feeRateUsdPerMs,
    depositedUsd: 100,
    currentValueUsd: input.currentValueUsd,
    valueMarkKnown: input.valueMarkKnown ?? true,
    ageMs: input.ageMs ?? 2 * HOUR_MS,
  });
}

describe("evaluateCompoundYieldGate (pure)", () => {
  it("refuses when the measured mark drift outweighs the measured fee rate", () => {
    // r = +0.30 %/h, e = (90 - 100)/100 over 2 h = -5.00 %/h -> -4.70 %/h.
    const result = gate({ feePctPerHour: 0.3, currentValueUsd: 90 });
    expect(result.verdict).toBe("negative");
    expect(result.netPctPerHour).toBeCloseTo(-4.7, 6);
    expect(result.reason).toContain("[compound-gate]");
    expect(result.reason).toContain("settle to SOL");
  });

  it("refuses a positive fee rate whose exposure nobody measured", () => {
    const result = gate({ feePctPerHour: 5, currentValueUsd: 100, valueMarkKnown: false });
    expect(result.verdict).toBe("unmeasured");
    expect(result.reason).toContain("exposure is unknown, not zero");
    expect(result.netPctPerHour).toBeNull();
  });

  it("refuses when the fee rate itself is unmeasured", () => {
    const result = gate({ feePctPerHour: 0, currentValueUsd: 101, feeRateUsdPerMs: null });
    expect(result.verdict).toBe("unmeasured");
    expect(result.reason).toContain("fee rate unmeasured");
  });

  it("refuses a position younger than the exposure window instead of reading zero exposure", () => {
    const result = gate({ feePctPerHour: 5, currentValueUsd: 101, ageMs: 60_000 });
    expect(result.verdict).toBe("unmeasured");
    expect(result.reason).toContain("exposure window");
  });

  it("never derives a fee rate from a sub-minute accrual window", () => {
    // A just-claimed position leaves a window of a few milliseconds; dividing
    // the accrued balance by it reported ~2,000 %/h and approved a compound on
    // a pool that was losing 8 %/h. The window must fall through instead.
    const rushed = measuredFeeRateUsdPerMs({
      pendingFeesUsd: 0.5,
      pendingWindowMs: 5,
      feeAprPct: null,
      positionSizeUsd: 1_000,
    });
    expect(rushed).toBeNull();
    const measured = measuredFeeRateUsdPerMs({
      pendingFeesUsd: 0.5,
      pendingWindowMs: 60_000,
      feeAprPct: null,
      positionSizeUsd: 1_000,
    });
    expect(measured?.source).toBe("pending-window");
    expect(measured?.rate).toBeCloseTo(0.5 / 60_000, 12);
  });

  it("approves a measured positive sum", () => {
    const result = gate({ feePctPerHour: 0.4, currentValueUsd: 101 });
    expect(result.verdict).toBe("approved");
    expect(result.netPctPerHour).toBeCloseTo(0.9, 6);
  });
});

/** Paper book with one seeded position; returns the compound event count. */
async function runPaperCompound(input: {
  currentValueUsd: number;
  ageMs: number;
  /** Pool price the paper mark is recomputed from (default: the entry price). */
  poolPrice?: number;
  /** Price the position was entered at (default 150). */
  entryPrice?: number;
  configOverrides?: Partial<AppConfig>;
}): Promise<{
  compounds: number;
  depositedUsd: number;
  gateRows: number;
  reasons: string[];
  mark: number;
}> {
  const entryPrice = input.entryPrice ?? 150;
  const layer = makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        tvlUsd: 100_000,
        // Realistic density for a concentrated pool (0.4 %/day at the pool
        // level): a fixture that books a fantasy fee rate would let r swamp e
        // and the whole test would pass for the wrong reason.
        fees24hUsd: 400,
        currentPrice: input.poolPrice ?? entryPrice,
        statsSource: "datapi",
      }),
    }),
    configOverrides: {
      paperTrading: true,
      paperPortfolioUsd: 10_000,
      // The seeded position occupies the only slot, so the cycle cannot ENTER a
      // second position whose own compound event would pollute the count.
      maxOpenPositions: 1,
      watchlistPools: [POOL],
      scanIntervalMs: 600_000,
      autoCompoundFees: true,
      feeDestination: "compound",
      feeClaimIntervalMs: 0,
      minCompoundFeesUsd: 0.01,
      compoundGasBufferUsd: 0.05,
      rebalanceGasCostSol: 0.00003,
      solPriceUsd: 150,
      maxPerPoolAllocationPct: 0.4,
      minPoolTvlUsd: 10_000,
      autoUpdate: false,
      ...input.configOverrides,
    },
    datapi: {
      getPoolData: (addr: string) =>
        Effect.succeed(addr === POOL ? makeDatapiStats({ address: POOL }) : null),
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition({
      ...makePosition({
        poolAddress: POOL,
        positionId: POS_ID,
        positionPubKey: null,
        depositedUsd: 1_000,
        currentValueUsd: input.currentValueUsd,
        entryPriceUsd: entryPrice,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        lowerBinId: 4980,
        upperBinId: 5020,
        timestamp: Date.now() - input.ageMs,
        // A claim clock consistent with the position's age: a window of a few
        // milliseconds would report a fantasy fee rate (see the
        // MIN_MEASURED_FEE_WINDOW_MS test below).
        lastFeeClaimAt: Date.now() - input.ageMs,
      }),
      valuationAnchorPriceUsd: entryPrice,
      valuationAnchorBinId: 5000,
      valuationAnchorValueUsd: 1_000,
      valuationAnchorQuotePriceUsd: 1,
    });
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 2_000 });
    const saved = yield* db.getPosition(POS_ID);
    const events = yield* db.getPositionEvents(POOL);
    const audit = yield* db.getRecentAudit(50);
    return {
      // Scoped to the seeded position: a second position entered in the same
      // cycle would otherwise own the compound event under test.
      compounds: events.filter((e) => e.event === "COMPOUND" && e.positionId === POS_ID).length,
      depositedUsd: saved?.depositedUsd ?? 0,
      gateRows: audit.filter(
        (row) => row.positionId === POS_ID && (row.reasoning ?? "").includes("[compound-gate]"),
      ).length,
      reasons: audit.filter((row) => row.positionId === POS_ID).map((row) => row.reasoning ?? ""),
      mark: saved?.currentValueUsd ?? 0,
    };
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          compounds: number;
          depositedUsd: number;
          gateRows: number;
          reasons: string[];
          mark: number;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
}

describe("paper compounding follows the derived gate, not the fee balance", () => {
  it("does not compound a losing position even when its accrued fees clear the floor", async () => {
    // The pool fell 20 % while the position sat in it for two hours: the mark
    // carries that exposure (e ≈ -10 %/h) against a fee rate near 1 %/h. The old
    // floor-only gate compounded on the accrued balance alone and would have
    // re-deployed fees into exactly this drift.
    const out = await runPaperCompound({
      currentValueUsd: 1_000,
      ageMs: 2 * HOUR_MS,
      entryPrice: 120,
      poolPrice: 100,
    });
    expect(out.compounds).toBe(0);
    expect(out.depositedUsd).toBe(1_000);
    expect(
      out.reasons.some((r) => r.includes("[compound-gate]") && r.includes("settle to SOL")),
    ).toBe(true);
  });

  it("does not compound a fresh position whose exposure window has not opened", async () => {
    const out = await runPaperCompound({ currentValueUsd: 1_000, ageMs: 30_000 });
    expect(out.compounds).toBe(0);
    expect(
      out.reasons.some((r) => r.includes("[compound-gate]") && r.includes("exposure window")),
    ).toBe(true);
  });

  it("compounds when the measured sum is positive", async () => {
    const out = await runPaperCompound({ currentValueUsd: 1_000, ageMs: 2 * HOUR_MS });
    expect(out.compounds).toBeGreaterThanOrEqual(1);
    expect(out.depositedUsd).toBeGreaterThan(1_000);
  });
});

describe("claimed fees are never stranded (AUTO_COMPOUND_FEES=false + FEE_DESTINATION=compound)", () => {
  it("converts a live claim instead of leaving the tokens in the wallet", async () => {
    const conversions: string[] = [];
    // SAFETY: the adapter double implements every member the claim pass reads
    // and the cast only satisfies the wider adapter contract.
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, tvlUsd: 100_000, fees24hUsd: 100 }) },
        {
          getAllWalletPositions: () =>
            Effect.succeed([
              { positionPubKey: POS_ID, poolAddress: POOL, lowerBinId: 4990, upperBinId: 5010 },
            ]),
          claimFees: () =>
            Effect.succeed({
              feeX: 100,
              feeY: 0,
              platformFeeX: 0,
              platformFeeY: 0,
              netFeeX: 100n,
              netFeeY: 0n,
              txSignature: "tx",
              netFeesUsd: 10,
            }),
          claimRewards: () =>
            Effect.succeed({ skipped: true, skipReason: null, rewards: [], txSignatures: [] }),
          getClaimableFeesUsd: () => Effect.succeed(10),
          convertClaimedFees: (_pool: string, destination: string) => {
            conversions.push(destination);
            return Effect.succeed({
              outputUsd: 10,
              outputAtomic: 1n,
              destination,
              txSignatures: ["convert-tx"],
              legResults: [],
            });
          },
        } as never,
      ),
      configOverrides: {
        paperTrading: false,
        scanIntervalMs: 300,
        feeClaimIntervalMs: 10_000_000,
        farmRewardsEnabled: false,
        watchlistPools: [POOL],
        autoCompoundFees: false,
        feeDestination: "compound",
      },
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(addr === POOL ? makeDatapiStats({ address: POOL }) : null),
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: POS_ID,
          lastFeeClaimAt: 0,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
      yield* runProgramCycle(program, { cycles: 2, fallbackMs: 2_500 });
    });
    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(Effect.provide(test, layer)),
    );
    // The bug: destination `compound` with compounding off ended in
    // `compoundPositionFees`, which returns immediately — claimed tokens sat in
    // the wallet, neither compounded nor converted.
    expect(conversions).toContain("accumulate-sol");
  });
});
