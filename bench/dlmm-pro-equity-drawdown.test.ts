/**
 * Live DLMM Pro open equity must be part of live portfolio value.
 *
 * Field incident (prism-new, v0.28.2): the first funded `$25.00` live DLMM Pro
 * position moved wallet cash into a metadata row (`dlmm-pro-live-position:*`)
 * that classic portfolio equity ignored, so `dailyDrawdownPct` read the
 * deposit as a ~18.8% drawdown and armed a false `daily_drawdown` pause.
 *
 * These tests exercise the real persisted record -> pure equity helper ->
 * `resolveRedeployPortfolioValueUsd` -> `computeDailyDrawdownPct` ->
 * `decideDailyDrawdownPass` / `shouldTriggerSafetyPause` path, plus the live
 * hook publication and the coordinator's mark persistence.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { asOwner, defaultAppConfig } from "./helpers.js";
import {
  createMetadataDlmmProLivePositionStore,
  dlmmProLiveOpenEquityUsd,
  runDlmmProLiveCycle,
  type DlmmProLiveCycleConfig,
  type DlmmProLiveCycleDeps,
  type DlmmProLiveEntryIntentStore,
  type DlmmProLivePositionRecord,
  type DlmmProLivePositionStore,
} from "../engine/dlmm-pro-live-cycle.js";
import type { DlmmProLiveAdapter } from "../engine/dlmm-pro-live.js";
import { runDlmmProLiveCycleHook } from "../engine/cycle/dlmm-pro-live-cycle-hook.js";
import {
  computeDailyDrawdownPct,
  resolveRedeployPortfolioValueUsd,
} from "../engine/cycle/program-policy.js";
import { decideDailyDrawdownPass } from "../engine/daily-drawdown-pause.js";
import { shouldTriggerSafetyPause } from "../engine/autonomous/safety-pauses.js";
import { drawdownPct, usdToSol } from "../engine/sol-equity.js";

const NOW = 1_800_000_000_000;
const POOL = "FakeDlmmProEquityPool11111111111111111111";
const POSITION = "FakeDlmmProEquityPosition111111111111111";
const NFT = "FakeDlmmProEquityNft111111111111111111111";
const NFT_ACCOUNT = "FakeDlmmProEquityNftAccount1111111111111";
const MINT_X = "FakeDlmmProEquityMintX111111111111111111";
const MINT_Y = "FakeDlmmProEquityMintY111111111111111111";

const REF = {
  kind: "position-nft",
  venue: "meteora-dlmm-pro",
  poolAddress: POOL,
  positionPubKey: POSITION,
  nftMint: NFT,
  nftTokenAccount: NFT_ACCOUNT,
} as const;

/** Wallet balance BEFORE the funded $25 entry (day's baseline equity). */
const BASELINE_USD = 133.1;
/** Wallet balance AFTER moving $25 into the live position. */
const WALLET_AFTER_ENTRY_USD = BASELINE_USD - 25;
const MAX_DAILY_DRAWDOWN_PCT = 10;
const SOL_PRICE_USD = 100;

function liveRecord(overrides: Partial<DlmmProLivePositionRecord> = {}): DlmmProLivePositionRecord {
  return {
    positionId: POSITION,
    reference: REF,
    poolAddress: POOL,
    tokenXMint: MINT_X,
    tokenYMint: MINT_Y,
    tokenXDecimals: 9,
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entrySolPriceUsd: SOL_PRICE_USD,
    tickSpacing: 10,
    lowerTick: -1000,
    upperTick: 1000,
    amountXAtomic: "125000000",
    amountYAtomic: "12500000",
    depositedUsd: 25,
    currentValueUsd: null,
    unclaimedFeesUsd: null,
    entryOverheadUsd: 0.01,
    openedAtMs: NOW - 60_000,
    peakEquityUsd: null,
    priorFeesUsd: 0,
    priorRewardsUsd: 0,
    limitUnwind: null,
    pendingLimitOrderCleanup: null,
    priorClaimUnpriced: false,
    lastReadFailedAtMs: null,
    consecutiveReadFailures: 0,
    closedAtMs: null,
    closeReason: null,
    realizedPnlUsd: null,
    realizedPnlSol: null,
    ...overrides,
  };
}

function memoryStore(
  initial: ReadonlyArray<DlmmProLivePositionRecord> = [],
): DlmmProLivePositionStore & { readonly rows: DlmmProLivePositionRecord[] } {
  const rows = [...initial];
  return {
    rows,
    list: () => Effect.succeed([...rows]),
    put: (record) =>
      Effect.sync(() => {
        const index = rows.findIndex((row) => row.positionId === record.positionId);
        if (index >= 0) rows[index] = record;
        else rows.push(record);
      }),
  };
}

function memoryIntents(): DlmmProLiveEntryIntentStore {
  return {
    list: () => Effect.succeed([]),
    put: () => Effect.void,
    remove: () => Effect.void,
  };
}

function memoryMetadataDb() {
  const metadata = new Map<string, string>();
  return {
    metadata,
    db: {
      getMetadataByPrefix: (prefix: string) =>
        Effect.succeed(new Map([...metadata.entries()].filter(([key]) => key.startsWith(prefix)))),
      setMetadata: (key: string, value: string) => {
        metadata.set(key, value);
        return Effect.void;
      },
      deleteMetadata: (key: string) => {
        metadata.delete(key);
        return Effect.void;
      },
    },
  };
}

/** Portfolio value exactly as the live cycle computes it for drawdown. */
function livePortfolioValueUsd(
  walletBalanceUsd: number,
  records: ReadonlyArray<DlmmProLivePositionRecord>,
): number {
  return resolveRedeployPortfolioValueUsd(
    false,
    true,
    0,
    walletBalanceUsd,
    [],
    dlmmProLiveOpenEquityUsd(records),
  );
}

function dailyDrawdown(portfolioValueUsd: number): number {
  return computeDailyDrawdownPct(BASELINE_USD, portfolioValueUsd);
}

function pauseReasonFor(dailyDrawdownPct: number): ReturnType<typeof shouldTriggerSafetyPause> {
  return shouldTriggerSafetyPause({
    dailyDrawdownPct,
    maxDailyDrawdownPct: MAX_DAILY_DRAWDOWN_PCT,
    solDailyDrawdownPct: null,
    maxSolDailyDrawdownPct: 0,
    solDailyDrawdownEnabled: false,
    consecutiveCoreDataFailures: 0,
    consecutiveExecutionFailures: 0,
    maxConsecutiveExecutionFailures: 3,
    oldestSettlementAgeMs: 0,
    settlementMaxPendingMs: 3_600_000,
  });
}

describe("dlmmProLiveOpenEquityUsd", () => {
  it("returns 0 for an empty book", () => {
    expect(dlmmProLiveOpenEquityUsd([])).toBe(0);
  });

  it("sums principal marks plus priced pending fees for open rows only", () => {
    const records = [
      liveRecord({ positionId: "a", currentValueUsd: 25, unclaimedFeesUsd: 0.5 }),
      liveRecord({ positionId: "b", currentValueUsd: 10, unclaimedFeesUsd: null }),
      liveRecord({
        positionId: "closed",
        currentValueUsd: 999,
        unclaimedFeesUsd: 999,
        closedAtMs: NOW,
      }),
    ];
    expect(dlmmProLiveOpenEquityUsd(records)).toBeCloseTo(35.5, 8);
  });

  it("falls back to the cost basis when the mark is unknown, but keeps a genuine zero", () => {
    expect(dlmmProLiveOpenEquityUsd([liveRecord({ currentValueUsd: null })])).toBe(25);
    expect(dlmmProLiveOpenEquityUsd([liveRecord({ currentValueUsd: 0 })])).toBe(0);
  });

  it("never emits NaN and ignores non-finite/negative figures", () => {
    const corrupt = liveRecord({
      depositedUsd: Number.NaN,
      currentValueUsd: Number.NaN,
      unclaimedFeesUsd: Number.POSITIVE_INFINITY,
    });
    expect(dlmmProLiveOpenEquityUsd([corrupt])).toBe(0);
    expect(
      dlmmProLiveOpenEquityUsd([
        liveRecord({ currentValueUsd: -5, unclaimedFeesUsd: -1, depositedUsd: 25 }),
      ]),
    ).toBe(25);
    // A bad fee figure must not poison an otherwise valid mark.
    expect(
      dlmmProLiveOpenEquityUsd([liveRecord({ currentValueUsd: 25, unclaimedFeesUsd: Number.NaN })]),
    ).toBe(25);
    expect(Number.isNaN(dlmmProLiveOpenEquityUsd([corrupt]))).toBe(false);
  });

  it("returns 0 in paper mode (separate virtual ledger, no real wallet SOL)", () => {
    const records = [liveRecord({ currentValueUsd: 25, unclaimedFeesUsd: 1 })];
    expect(dlmmProLiveOpenEquityUsd(records, true)).toBe(0);
    expect(dlmmProLiveOpenEquityUsd(records, false)).toBe(26);
  });
});

describe("live DLMM Pro equity in portfolio value and daily drawdown", () => {
  it("a funded $25 entry is equity-neutral: $133.10 stays $133.10, drawdown 0%, no pause", () => {
    // Immediately after open the mark is still unknown: the cost basis counts.
    const justOpened = [liveRecord({ currentValueUsd: null })];
    expect(livePortfolioValueUsd(WALLET_AFTER_ENTRY_USD, justOpened)).toBeCloseTo(BASELINE_USD, 8);
    expect(dailyDrawdown(livePortfolioValueUsd(WALLET_AFTER_ENTRY_USD, justOpened))).toBe(0);
    expect(pauseReasonFor(0)).toBeNull();

    // One cycle later the mark has landed at cost.
    const marked = [liveRecord({ currentValueUsd: 25, unclaimedFeesUsd: 0 })];
    expect(livePortfolioValueUsd(WALLET_AFTER_ENTRY_USD, marked)).toBeCloseTo(BASELINE_USD, 8);
    expect(dailyDrawdown(livePortfolioValueUsd(WALLET_AFTER_ENTRY_USD, marked))).toBe(0);
    expect(pauseReasonFor(0)).toBeNull();
  });

  it("auto-resolves a pre-existing false daily_drawdown pause once equity is counted", () => {
    const marked = [liveRecord({ currentValueUsd: 25, unclaimedFeesUsd: 0 })];
    const measuredDrawdown = dailyDrawdown(livePortfolioValueUsd(WALLET_AFTER_ENTRY_USD, marked));
    expect(measuredDrawdown).toBe(0);

    // Without the open position this is the v0.28.2 false breach.
    expect(dailyDrawdown(WALLET_AFTER_ENTRY_USD)).toBeGreaterThan(MAX_DAILY_DRAWDOWN_PCT);

    expect(
      decideDailyDrawdownPass({
        pauseStatus: "daily_drawdown",
        mode: "live",
        dailyDrawdownPct: measuredDrawdown,
        maxDailyDrawdownPct: MAX_DAILY_DRAWDOWN_PCT,
        dayRolledOver: false,
      }),
    ).toEqual({ resolve: true, arm: false });
  });

  it("a genuine DLMM Pro mark drop still arms the real safety pause", () => {
    // The ~11.3% mid-loss from the incident report ($25 -> $10) is a real
    // breach, not a wallet transfer.
    const midLoss = [liveRecord({ currentValueUsd: 10, unclaimedFeesUsd: 0 })];
    const midLossPortfolio = livePortfolioValueUsd(WALLET_AFTER_ENTRY_USD, midLoss);
    expect(midLossPortfolio).toBeCloseTo(118.1, 8);
    expect(dailyDrawdown(midLossPortfolio)).toBeGreaterThan(MAX_DAILY_DRAWDOWN_PCT);
    expect(pauseReasonFor(dailyDrawdown(midLossPortfolio))).toBe("daily_drawdown");

    const losing = [liveRecord({ currentValueUsd: 5, unclaimedFeesUsd: 0 })];
    const portfolio = livePortfolioValueUsd(WALLET_AFTER_ENTRY_USD, losing);
    expect(portfolio).toBeCloseTo(WALLET_AFTER_ENTRY_USD + 5, 8);

    const measuredDrawdown = dailyDrawdown(portfolio);
    expect(measuredDrawdown).toBeGreaterThan(MAX_DAILY_DRAWDOWN_PCT);
    expect(pauseReasonFor(measuredDrawdown)).toBe("daily_drawdown");
    expect(
      decideDailyDrawdownPass({
        pauseStatus: "none",
        mode: "live",
        dailyDrawdownPct: measuredDrawdown,
        maxDailyDrawdownPct: MAX_DAILY_DRAWDOWN_PCT,
        dayRolledOver: false,
      }),
    ).toEqual({ resolve: false, arm: true });

    // The SOL twin derives from the same fixed portfolio value.
    const baselineSol = usdToSol(BASELINE_USD, SOL_PRICE_USD);
    const currentSol = usdToSol(portfolio, SOL_PRICE_USD);
    expect(drawdownPct(baselineSol, currentSol)).toBeCloseTo(measuredDrawdown, 8);
  });

  it("paper mode ignores metadata live rows (no cross-contamination of paper equity)", () => {
    const records = [liveRecord({ currentValueUsd: 25, unclaimedFeesUsd: 1 })];
    const paperCashUsd = BASELINE_USD;
    const paperPortfolio = resolveRedeployPortfolioValueUsd(
      true,
      true,
      paperCashUsd,
      WALLET_AFTER_ENTRY_USD,
      [],
      dlmmProLiveOpenEquityUsd(records, true),
    );
    expect(paperPortfolio).toBeCloseTo(paperCashUsd, 8);
    expect(dlmmProLiveOpenEquityUsd(records, true)).toBe(0);
  });

  it("ignores a non-finite runtime equity figure instead of corrupting portfolio value", () => {
    expect(resolveRedeployPortfolioValueUsd(false, true, 0, 100, [], Number.NaN)).toBe(100);
    expect(resolveRedeployPortfolioValueUsd(false, true, 0, 100, [], -25)).toBe(100);
  });
});

describe("metadata store and live cycle hook publish open live equity", () => {
  it("round-trips the mark fields and values a just-opened row at cost", async () => {
    const { db } = memoryMetadataDb();
    const store = createMetadataDlmmProLivePositionStore(db);
    await Effect.runPromise(store.put(liveRecord({ currentValueUsd: null })));

    const rows = await Effect.runPromise(store.list());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.currentValueUsd).toBeNull();
    expect(rows[0]?.unclaimedFeesUsd).toBeNull();
    expect(dlmmProLiveOpenEquityUsd(rows)).toBe(25);

    await Effect.runPromise(store.put(liveRecord({ currentValueUsd: 10, unclaimedFeesUsd: 1 })));
    const marked = await Effect.runPromise(store.list());
    expect(dlmmProLiveOpenEquityUsd(marked)).toBe(11);
  });

  it("normalizes legacy rows without the mark fields to the cost basis", async () => {
    const { db, metadata } = memoryMetadataDb();
    const legacy = liveRecord({ currentValueUsd: null });
    // Simulate a row written before the mark fields existed.
    const { currentValueUsd: _value, unclaimedFeesUsd: _fees, ...legacyRow } = legacy;
    metadata.set(`dlmm-pro-live-position:${POSITION}`, JSON.stringify(legacyRow));

    const store = createMetadataDlmmProLivePositionStore(db);
    const rows = await Effect.runPromise(store.list());
    expect(rows[0]?.currentValueUsd).toBeNull();
    expect(rows[0]?.unclaimedFeesUsd).toBeNull();
    expect(dlmmProLiveOpenEquityUsd(rows)).toBe(25);
  });

  it("publishes the persisted book's equity to the runtime", async () => {
    const { db } = memoryMetadataDb();
    const store = createMetadataDlmmProLivePositionStore(db);
    await Effect.runPromise(store.put(liveRecord({ currentValueUsd: 10, unclaimedFeesUsd: 1 })));

    let equityUsd: number | null = null;
    await Effect.runPromise(
      runDlmmProLiveCycleHook({
        config: defaultAppConfig({
          dlmmProLiveEnabled: false,
          paperTrading: false,
          walletPrivateKey: "",
        }),
        db,
        prices: { getTokenPrices: () => Effect.succeed({}) },
        market: null,
        trackedPositions: [],
        enterPauseReason: null,
        onOpenExposure: () => {},
        onOpenEquityUsd: (value) => {
          equityUsd = value;
        },
      }),
    );
    expect(equityUsd).toBe(11);
  });

  it("publishes 0 in paper mode even with a persisted live row", async () => {
    const { db } = memoryMetadataDb();
    const store = createMetadataDlmmProLivePositionStore(db);
    await Effect.runPromise(store.put(liveRecord({ currentValueUsd: 25 })));

    let equityUsd: number | null = null;
    await Effect.runPromise(
      runDlmmProLiveCycleHook({
        config: defaultAppConfig({
          dlmmProLiveEnabled: false,
          paperTrading: true,
          walletPrivateKey: "",
        }),
        db,
        prices: { getTokenPrices: () => Effect.succeed({}) },
        market: null,
        trackedPositions: [],
        enterPauseReason: null,
        onOpenExposure: () => {},
        onOpenEquityUsd: (value) => {
          equityUsd = value;
        },
      }),
    );
    expect(equityUsd).toBe(0);
  });

  it("the coordinator persists the principal mark and pending fees it just read", async () => {
    const store = memoryStore([liveRecord({ currentValueUsd: null })]);
    const positionRead = {
      venue: "meteora-dlmm-pro",
      poolAddress: POOL,
      reference: REF,
      range: { kind: "ticks", lowerTick: -1000, upperTick: 1000 },
      inRange: true,
      amountXAtomic: "125000000",
      amountYAtomic: "12500000",
      pendingFeeXAtomic: "0",
      pendingFeeYAtomic: "0",
      pendingRewardsUsd: 0,
      exitBlocked: false,
      exitBlockReason: null,
    } as const;
    const adapter = asOwner<DlmmProLiveAdapter>({
      reconcilePosition: async () => ({ status: "present", position: positionRead }),
      getPositionValueUsd: async () => 24.5,
      getClaimableFeesUsd: async () => 0.5,
    });
    const config: DlmmProLiveCycleConfig = {
      gate: {
        enabled: false,
        paperTrading: false,
        hasWallet: false,
        executionPortAvailable: false,
      },
      maxSizeUsd: 25,
      maxOpenPositions: 1,
      maxPositionsPerToken: 0,
      stablecoinMints: new Set<string>(),
      minTvlUsd: 20_000,
      minFeeAprPct: 50,
      minPoolAgeHours: 24,
      takeProfitPct: 0.1,
      stopLossPct: 0.15,
      trailingStopPct: 0,
      maxHoldMs: 12 * 3_600_000,
      rangeHalfWidthPct: 0.15,
      slippageBps: 100,
      limitUnwind: null,
      enterPauseReason: null,
    };
    const deps: DlmmProLiveCycleDeps = {
      nowMs: NOW,
      config,
      adapter,
      store,
      entryIntents: memoryIntents(),
      candidates: [],
      requestedSizeUsd: 25,
      existingOpenPositions: [],
      pricesUsd: new Map(),
      solPriceUsd: SOL_PRICE_USD,
      estimateCloseCostsUsd: () => 0,
      limitUnwindPort: null,
      limitUnwindSigner: null,
      ownerAddress: "owner",
      onWarning: () => {},
    };

    const outcome = await Effect.runPromise(runDlmmProLiveCycle(deps));
    expect(outcome.exits).toHaveLength(0);
    expect(store.rows[0]?.currentValueUsd).toBe(24.5);
    expect(store.rows[0]?.unclaimedFeesUsd).toBe(0.5);
    expect(outcome.openEquityUsd).toBe(25);
    expect(livePortfolioValueUsd(WALLET_AFTER_ENTRY_USD, store.rows)).toBeCloseTo(BASELINE_USD, 8);
  });
});
