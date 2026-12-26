/** Paper auto-compound simulation: accrued paper fees move into the position's
 * cost basis/value on the claim cadence once they clear the same gate and
 * per-pool headroom used by live compounding. */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { executePaper, program } from "../engine/program.js";
import {
  makePool,
  makePosition,
  makeTestLayer,
  makeAdapter,
  asOwner,
  runProgramCycle,
} from "./helpers.js";
import { DbService } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PoolState } from "../engine/types.js";

const POOL = "PaperCompoundPool111111111111111111111111111111";
const POS_ID = "paper-compound";

function paperCompoundConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    paperTrading: true,
    paperPortfolioUsd: 10_000,
    watchlistPools: [POOL],
    scanIntervalMs: 600_000,
    autoCompoundFees: true,
    feeDestination: "compound",
    feeClaimIntervalMs: 0,
    minCompoundFeesUsd: 0.5,
    compoundGasBufferUsd: 0.05,
    rebalanceGasCostSol: 0.00003,
    solPriceUsd: 150,
    maxPerPoolAllocationPct: 0.4,
    minPoolTvlUsd: 10_000,
    autoUpdate: false,
    ...overrides,
  };
}

async function runPaperCycle(overrides: {
  configOverrides?: Partial<AppConfig>;
  poolOverrides?: Partial<PoolState>;
}) {
  const layer = makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        tvlUsd: 100_000,
        fees24hUsd: 4_000,
        statsSource: "datapi",
        ...overrides.poolOverrides,
      }),
    }),
    configOverrides: paperCompoundConfig(overrides.configOverrides),
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition({
      ...makePosition({
        poolAddress: POOL,
        positionId: POS_ID,
        positionPubKey: null,
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        entryPriceUsd: 150,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        lowerBinId: 4980,
        upperBinId: 5020,
        // An hour old: the derived [compound-gate] needs a position age over its
        // exposure window before any term can be measured (a just-entered
        // position has no exposure rate, so it does not compound).
        timestamp: Date.now() - 3_600_000,
        lastFeeClaimAt: Date.now() - 3_600_000,
      }),
      valuationAnchorPriceUsd: 150,
      valuationAnchorBinId: 5000,
      valuationAnchorValueUsd: 1_000,
      valuationAnchorQuotePriceUsd: 1,
    });
    yield* runProgramCycle(program, { cycles: 1, fallbackMs: 2_000 });
    const saved = yield* db.getPosition(POS_ID);
    const events = yield* db.getPositionEvents(POOL);
    return { saved, events };
  });
  const outcome = await Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          saved: PositionRecord | undefined;
          events: ReadonlyArray<{
            event: string;
            valueUsd: number | null;
            metadata: string | null;
          }>;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
  return outcome;
}

interface PaperCompoundMetadata {
  readonly kind?: string;
  readonly compoundedFeesUsd?: number;
}

function parsePaperCompoundMetadata(raw: string | null): PaperCompoundMetadata {
  const parsed: unknown = JSON.parse(raw ?? "{}");
  if (Object.prototype.toString.call(parsed) !== "[object Object]") return {};
  // SAFETY: The engine writes this event metadata as a JSON object; missing
  // optional fields read as undefined on the typed view.
  return parsed as PaperCompoundMetadata;
}

describe("paper auto-compound simulation", () => {
  it("compounds accrued paper fees into cost basis and anchor value", async () => {
    const out = await runPaperCycle({});
    const compoundEvents = out.events.filter((e) => e.event === "COMPOUND");
    expect(compoundEvents.length).toBeGreaterThanOrEqual(1);
    const meta = parsePaperCompoundMetadata(compoundEvents[0]?.metadata ?? null);
    expect(meta.kind).toBe("paper_compound");
    expect(meta.compoundedFeesUsd ?? 0).toBeGreaterThan(0);
    expect(out.saved?.depositedUsd ?? 0).toBeGreaterThan(1_000);
    expect(out.saved?.valuationAnchorValueUsd ?? 0).toBeGreaterThan(1_000);
    const accrued = (out.saved?.cumulativeFeesClaimedUsd ?? 0) > 0;
    expect(accrued).toBe(true);
  });

  it("leaves accrual as fee-only when auto-compound is disabled", async () => {
    const out = await runPaperCycle({ configOverrides: { autoCompoundFees: false } });
    expect(out.events.some((e) => e.event === "COMPOUND")).toBe(false);
    expect(out.saved?.depositedUsd).toBe(1_000);
    expect(out.saved?.valuationAnchorValueUsd).toBe(1_000);
    expect(out.saved?.cumulativeFeesClaimedUsd ?? 0).toBeGreaterThan(0);
  });

  it("does not double-credit compounded fees in the exit cash ledger", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({
          address: POOL,
          tvlUsd: 100_000,
          fees24hUsd: 4_000,
          statsSource: "datapi",
        }),
      }),
      configOverrides: paperCompoundConfig(),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition({
        ...makePosition({
          poolAddress: POOL,
          positionId: POS_ID,
          positionPubKey: null,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          entryPriceUsd: 150,
          entryAmountXUsd: 500,
          entryAmountYUsd: 500,
          lowerBinId: 4980,
          upperBinId: 5020,
          // An hour old so the derived [compound-gate] has a measured exposure
          // window (see the sibling seeds above).
          timestamp: Date.now() - 3_600_000,
          lastFeeClaimAt: Date.now() - 3_600_000,
        }),
        valuationAnchorPriceUsd: 150,
        valuationAnchorBinId: 5000,
        valuationAnchorValueUsd: 1_000,
        valuationAnchorQuotePriceUsd: 1,
      });
      yield* runProgramCycle(program, { cycles: 1, fallbackMs: 2_000 });
      const compounded = yield* db.getPosition(POS_ID);
      const events = yield* db.getPositionEvents(POOL);
      if (compounded === null) return { error: "position missing" as const };
      const compoundEvent = events.find((event) => event.event === "COMPOUND");
      const compoundMetadata = parsePaperCompoundMetadata(compoundEvent?.metadata ?? null);
      const compoundedFeesUsd = compoundMetadata.compoundedFeesUsd ?? 0;

      let creditedCashUsd = 0;
      const result = yield* executePaper(
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          db,
          trackedPositions: new Map([[POS_ID, compounded]]),
          // SAFETY: EXIT path does not touch strategy methods; fixture satisfies the type.
          strategy: {
            computeMetrics: () => {
              throw new Error("not used");
            },
            checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
            computeBinUtilization: () => 1,
            computeFeeIlRatio: () => 1,
            recommendBinRange: (active: number) => ({
              lowerBinId: active - 20,
              upperBinId: active + 20,
            }),
            passesPreFilter: () => true,
          } as never,
          entryStrategySpec: "spot",
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          feeCaptureConversionCostPct: 0,
          harvestTxCostUsdEst: 0,
          // Explicitly zero the W3-FIDELITY components so this legacy seeded
          // row settles at exact principal + liquid fees (no priority fee).
          paperPriorityFeeUsd: 0,
          paperRentLockLamports: 0,
          paperExitShortfallBps: 0,
          solPriceUsd: 150,
          creditPaperCash: (netCreditUsd: number) => {
            creditedCashUsd = netCreditUsd;
          },
        },
        {
          action: "EXIT",
          poolAddress: POOL,
          positionId: POS_ID,
          confidence: 1,
          reasoning: "[test] close compounded paper position",
        },
        {
          activeBinId: 5000,
          binStep: 10,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          currentPrice: 150,
        },
      );
      const closed = yield* db.getPosition(POS_ID);
      return {
        error: null,
        compounded,
        compoundedFeesUsd,
        creditedCashUsd,
        result,
        closed,
      };
    });
    const out = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          | { readonly error: "position missing" }
          | {
              readonly error: null;
              readonly compounded: PositionRecord;
              readonly compoundedFeesUsd: number;
              readonly creditedCashUsd: number;
              readonly result: { executed: boolean; error?: string };
              readonly closed: PositionRecord | null;
            },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(out.error).toBeNull();
    if (out.error !== null) return;
    expect(out.compoundedFeesUsd).toBeGreaterThan(0);
    expect(out.result.executed).toBe(true);
    // Compounded fees live in cost basis / currentValue; they must NOT also be
    // credited as liquid fees at exit cash settlement.
    expect(out.creditedCashUsd).toBeCloseTo(out.compounded.currentValueUsd, 6);
    expect(out.creditedCashUsd).toBeLessThan(
      out.compounded.currentValueUsd + out.compounded.cumulativeFeesClaimedUsd - 1e-9,
    );
    // Realized PnL still counts the fees exactly once (compounded in value).
    expect(out.closed?.realizedPnlUsd ?? 0).toBeCloseTo(out.compoundedFeesUsd, 6);
    // Cash ledger: entry debited $1,000, exit credited $1,000 + compounded fees.
    expect(out.creditedCashUsd - 1_000).toBeCloseTo(out.compoundedFeesUsd, 6);
  });
});
