/**
 * Issue #620: SOL-denominated live realized PnL must key off the FULL
 * validated live cycle SOL price — never the budget-capped
 * `min(config, live)` SOL-reserve estimate and never the `SOL_PRICE_USD`
 * config fallback. Unavailable/non-positive live price → SOL twin NULL
 * while the USD figure books unchanged.
 *
 * Failure modes pinned here:
 *  1. `liveCycleSolPriceUsd` falls back to config when the cycle price is
 *     absent/invalid (fabricates a SOL figure from a stale config price).
 *  2. Live ENTER stamps the budget cap / config instead of the full live
 *     price (entry basis wrong whenever live > config or mode is USDC).
 *  3. Live EXIT (ledger path) denominates proceeds at the cap/config —
 *     USD realized must be identical at every cycle price, SOL must move.
 *  4. Attributed settlement stamps the direct SOL leg at the cap/config
 *     (or prices it when no live price exists at all).
 *  5. Manual `prism close` denominates at the config price.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import {
  DbService,
  type AdapterApi,
  type DbApi,
  type EntryPrepApi,
  type RevenueConfigApi,
  type StrategyApi,
} from "../engine/services.js";
import { executeLive } from "../engine/program.js";
import { liveCycleSolPriceUsd, liveExitSolPrices } from "../engine/cycle/execution-context.js";
import { manualCloseAccounting } from "../cli/close.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { TEST_ZERO_HARVEST_GATE, asOwner, makePosition } from "./helpers.js";

const POOL = "PoolSolPrice620111111111111111111111111111";
const WALLET = "WalletSolPrice6201111111111111111111111111";

const CONFIG_SOL_PRICE = 150;
const LIVE_SOL_PRICE = 200;
const ENTRY_SOL_PRICE = 100;

// ─── Live ENTER stamp + EXIT denomination through executeLive ───────────────

const noopStrategy: StrategyApi = {
  computeMetrics: () => {
    throw new Error("strategy metrics not used on these paths");
  },
  checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
  computeBinUtilization: () => 1,
  computeFeeIlRatio: () => 1,
  recommendBinRange: (activeBinId: number) => ({
    lowerBinId: activeBinId - 20,
    upperBinId: activeBinId + 20,
  }),
  passesPreFilter: () => true,
};

const revenueConfigSvc: RevenueConfigApi = {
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
};

const entryPrep: EntryPrepApi = { prepareEntryTokens: () => Effect.succeed(undefined) };

type ExitResult = Effect.Success<ReturnType<AdapterApi["exitPosition"]>>;

function exitResult(overrides: Partial<ExitResult> = {}): ExitResult {
  return {
    txSignature: "tx-exit",
    txSignatures: ["tx-exit"],
    withdrawnXAtomic: "0",
    withdrawnYAtomic: "0",
    withdrawnUsd: null,
    pendingFeeXAtomic: "0",
    pendingFeeYAtomic: "0",
    pendingFeeUsd: 0,
    sweptRewards: [],
    ...overrides,
  };
}

function mockAdapter(overrides: Partial<AdapterApi> = {}): AdapterApi {
  // SAFETY: test fixture supplies every required AdapterApi method for the live paths under test.
  return {
    hasWallet: () => true,
    getWalletAddress: () => WALLET,
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
    getPoolState: () => Effect.fail(new Error("not used")),
    getBinArray: () => Effect.fail(new Error("not used")),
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
        positionPubKey: "pos-1",
        txSignature: "tx-enter",
        depositMode: "two-sided" as const,
        amountXUsd: positionSizeUsd / 2,
        amountYUsd: positionSizeUsd / 2,
        entryOverheadUsd: 2,
      }),
    exitPosition: () => Effect.succeed(exitResult()),
    rebalancePosition: () =>
      Effect.succeed({ positionPubKey: "pos-1", txSignatures: ["tx-rebalance"] }),
    claimFees: () =>
      Effect.succeed({
        txSignature: "tx-claim",
        feeX: 0,
        feeY: 0,
        platformFeeX: 0,
        platformFeeY: 0,
        netFeeX: 0,
        netFeeY: 0,
        netFeesUsd: 0,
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
    getWalletHoldings: () => Effect.succeed(new Map()),
    getTokenPrices: () => Effect.succeed({}),
    getTokenDecimals: () => Effect.succeed(6),
    quoteSwapUSDCForToken: () => Effect.succeed({}),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
    ...overrides,
  } as AdapterApi;
}

const POOL_BASE = {
  activeBinId: 5000,
  binStep: 10,
  tokenXSymbol: "SOL",
  tokenYSymbol: "USDC",
  tokenX: SOL_MINT,
  tokenY: USDC_MINT,
  currentPrice: 100,
} as const;

async function withDb<T>(fn: (db: DbApi) => Effect.Effect<T, Error, never>): Promise<T> {
  return Effect.runPromise(
    asOwner<Effect.Effect<T, Error, never>>(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* fn(db);
      }).pipe(Effect.provide(DbLive(":memory:"))),
    ),
  );
}

interface LiveDepsOptions {
  readonly solPriceUsd: number;
  readonly cycleSolPriceUsd?: number;
  readonly autonomous?: boolean;
  readonly exit?: ExitResult;
}

function liveDeps(db: DbApi, tracked: Map<string, PositionRecord>, options: LiveDepsOptions) {
  const exit = options.exit;
  return {
    runnerSwapCostPct: 0,
    feeCaptureHarvestCostUsd: 0,
    rugExitLossPct: 0.5,
    rugTokenBlockMs: 604_800_000,
    stablecoinMints: new Set<string>(),
    adapter: mockAdapter(exit !== undefined ? { exitPosition: () => Effect.succeed(exit) } : {}),
    strategy: noopStrategy,
    db,
    revenueConfigSvc,
    trackedPositions: tracked,
    entryPrep,
    harvestGate: TEST_ZERO_HARVEST_GATE,
    solPriceUsd: options.solPriceUsd,
    ...(options.cycleSolPriceUsd !== undefined
      ? { cycleSolPriceUsd: options.cycleSolPriceUsd }
      : undefined),
    entryStrategySpec: "spot" as const,
    ...(options.autonomous === true
      ? {
          autonomous: {
            mode: "live" as const,
            walletAddress: WALLET,
            agentInstanceId: "agent-620",
            settlementMaxPendingMs: 600_000,
            settlementDustUsd: 0.1,
          },
        }
      : undefined),
  };
}

describe("liveCycleSolPriceUsd resolution (#620)", () => {
  it("uses the full live cycle price even when it exceeds the config price", async () => {
    await withDb((db) =>
      Effect.sync(() => {
        const deps = liveDeps(db, new Map(), {
          solPriceUsd: CONFIG_SOL_PRICE,
          cycleSolPriceUsd: LIVE_SOL_PRICE,
        });
        expect(liveCycleSolPriceUsd(deps)).toBe(LIVE_SOL_PRICE);
      }),
    );
  });

  it("returns null (never the config fallback) when no cycle price was supplied", async () => {
    await withDb((db) =>
      Effect.sync(() => {
        const deps = liveDeps(db, new Map(), { solPriceUsd: CONFIG_SOL_PRICE });
        expect(liveCycleSolPriceUsd(deps)).toBeNull();
      }),
    );
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "returns null for an invalid cycle price (%s)",
    async (cycleSolPriceUsd) => {
      await withDb((db) =>
        Effect.sync(() => {
          const deps = liveDeps(db, new Map(), {
            solPriceUsd: CONFIG_SOL_PRICE,
            cycleSolPriceUsd,
          });
          expect(liveCycleSolPriceUsd(deps)).toBeNull();
        }),
      );
    },
  );

  it("exit prices pair the stored entry stamp with the validated cycle price only", async () => {
    const pos = makePosition({ entrySolPriceUsd: ENTRY_SOL_PRICE });
    await withDb((db) =>
      Effect.sync(() => {
        const withCycle = liveDeps(db, new Map(), {
          solPriceUsd: CONFIG_SOL_PRICE,
          cycleSolPriceUsd: LIVE_SOL_PRICE,
        });
        expect(liveExitSolPrices(withCycle, pos)).toEqual({
          entrySolPriceUsd: ENTRY_SOL_PRICE,
          exitSolPriceUsd: LIVE_SOL_PRICE,
        });
        const withoutCycle = liveDeps(db, new Map(), { solPriceUsd: CONFIG_SOL_PRICE });
        expect(liveExitSolPrices(withoutCycle, pos)).toEqual({
          entrySolPriceUsd: ENTRY_SOL_PRICE,
          exitSolPriceUsd: null,
        });
      }),
    );
  });
});

describe("live ENTER stamp (#620)", () => {
  it("stamps the full live cycle price, not the min(config, live) budget cap", async () => {
    // Budget cap would be min(100, 160) = 100 and the config fallback 100;
    // the stamp must be the full live 160.
    const stamped = await withDb((db) =>
      Effect.gen(function* () {
        const tracked = new Map<string, PositionRecord>();
        const entered = yield* executeLive(
          liveDeps(db, tracked, {
            solPriceUsd: 100,
            cycleSolPriceUsd: 160,
          }),
          {
            action: "ENTER",
            poolAddress: POOL,
            confidence: 0.8,
            reasoning: "entry",
            positionSizeUsd: 100,
          },
          POOL_BASE,
        );
        expect(entered.executed).toBe(true);
        return yield* db.getPosition("pos-1");
      }),
    );
    expect(stamped?.entrySolPriceUsd).toBe(160);
  });

  it("stamps null when no validated live cycle price exists (config never stamps)", async () => {
    const stamped = await withDb((db) =>
      Effect.gen(function* () {
        const tracked = new Map<string, PositionRecord>();
        const entered = yield* executeLive(
          liveDeps(db, tracked, {
            solPriceUsd: CONFIG_SOL_PRICE,
          }),
          {
            action: "ENTER",
            poolAddress: POOL,
            confidence: 0.8,
            reasoning: "entry",
            positionSizeUsd: 100,
          },
          POOL_BASE,
        );
        expect(entered.executed).toBe(true);
        return yield* db.getPosition("pos-1");
      }),
    );
    expect(stamped?.entrySolPriceUsd).toBeNull();
  });
});

describe("live EXIT ledger denomination (#620)", () => {
  // Deposit $100 at entry SOL $100; exit withdraws $112 gross − $2 measured
  // overhead = $110 net, no fees/rewards/costs → USD realized +$10 at ANY
  // cycle SOL price; SOL realized = 110/exit − 100/100.
  function seededPosition(): PositionRecord {
    return makePosition({
      positionId: "pos-1",
      positionPubKey: "pos-1",
      poolAddress: POOL,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tokenXMint: SOL_MINT,
      tokenYMint: USDC_MINT,
      depositedUsd: 100,
      currentValueUsd: 100,
      entryOverheadUsd: 2,
      entrySolPriceUsd: ENTRY_SOL_PRICE,
    });
  }

  const pricedExit = exitResult({
    withdrawnUsd: 110,
    grossWithdrawnUsd: 112,
    entryOverheadUsd: 2,
    withdrawnXAtomic: "1000000000",
    withdrawnYAtomic: "10000000",
    tokenXMint: SOL_MINT,
    tokenYMint: USDC_MINT,
  });

  async function closeAt(options: LiveDepsOptions): Promise<PositionRecord | null> {
    return withDb((db) =>
      Effect.gen(function* () {
        const pos = seededPosition();
        const tracked = new Map<string, PositionRecord>([["pos-1", pos]]);
        yield* db.savePosition(pos);
        const exited = yield* executeLive(
          liveDeps(db, tracked, {
            exit: pricedExit,
            ...options,
          }),
          { action: "EXIT", poolAddress: POOL, confidence: 0.9, reasoning: "close" },
          POOL_BASE,
        );
        expect(exited.executed).toBe(true);
        return yield* db.getPosition("pos-1");
      }),
    );
  }

  it("denominates SOL at the full live price (live > config) while USD is unchanged", async () => {
    const closed = await closeAt({
      solPriceUsd: CONFIG_SOL_PRICE,
      cycleSolPriceUsd: LIVE_SOL_PRICE,
    });
    expect(closed?.realizedPnlUsd).toBeCloseTo(10, 8);
    // 110/200 − 100/100 = −0.45 (at the $150 config fallback it would be −0.267).
    expect(closed?.realizedPnlSol).toBeCloseTo(-0.45, 8);
  });

  it("denominates SOL at the full live price when live < config (no budget-cap floor)", async () => {
    const closed = await closeAt({ solPriceUsd: CONFIG_SOL_PRICE, cycleSolPriceUsd: 50 });
    expect(closed?.realizedPnlUsd).toBeCloseTo(10, 8);
    // 110/50 − 1 = 1.2 (the budget cap min(150, 50) coincides here, the
    // config fallback 150 would give −0.267).
    expect(closed?.realizedPnlSol).toBeCloseTo(1.2, 8);
  });

  it("keeps USD realized and nulls the SOL twin when no cycle price exists", async () => {
    const closed = await closeAt({ solPriceUsd: CONFIG_SOL_PRICE });
    expect(closed?.realizedPnlUsd).toBeCloseTo(10, 8);
    expect(closed?.realizedPnlSol).toBeNull();
  });

  it.each([0, -5, Number.NaN])(
    "keeps USD realized and nulls the SOL twin for invalid cycle price %s",
    async (cycleSolPriceUsd) => {
      const closed = await closeAt({ solPriceUsd: CONFIG_SOL_PRICE, cycleSolPriceUsd });
      expect(closed?.realizedPnlUsd).toBeCloseTo(10, 8);
      expect(closed?.realizedPnlSol).toBeNull();
    },
  );
});

describe("attributed settlement direct SOL leg (#620)", () => {
  // 1 SOL withdrawn leg: the v35 close-SOL stamp must price at the full
  // live cycle price (200), never the $100 config / budget cap.
  const attributedExit = exitResult({
    withdrawnUsd: null,
    grossWithdrawnUsd: null,
    entryOverheadUsd: 2,
    withdrawnXAtomic: "1000000000",
    withdrawnYAtomic: "5000000",
    tokenXMint: SOL_MINT,
    tokenYMint: USDC_MINT,
    // No adapter direct-leg total (legacy mock shape): the v35 close-SOL
    // stamp is computed here from the cycle exit price and mirrored into
    // the direct column.
  });

  async function closeAttributed(options: LiveDepsOptions): Promise<PositionRecord | null> {
    return withDb((db) =>
      Effect.gen(function* () {
        const pos = makePosition({
          positionId: "pos-1",
          positionPubKey: "pos-1",
          poolAddress: POOL,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          tokenXMint: SOL_MINT,
          tokenYMint: USDC_MINT,
          depositedUsd: 100,
          currentValueUsd: 100,
          entryOverheadUsd: 2,
          entrySolPriceUsd: ENTRY_SOL_PRICE,
          // Fresh ENTER rows carry no stamp yet (the helpers default 0
          // would survive the save COALESCE and mask an unpriced stamp).
          settlementCloseSolProceedsUsd: null,
          settlementDirectLegProceedsUsd: null,
        });
        const tracked = new Map<string, PositionRecord>([["pos-1", pos]]);
        yield* db.savePosition(pos);
        const exited = yield* executeLive(
          liveDeps(db, tracked, {
            autonomous: true,
            exit: attributedExit,
            ...options,
          }),
          { action: "EXIT", poolAddress: POOL, confidence: 0.9, reasoning: "close" },
          POOL_BASE,
        );
        expect(exited.executed).toBe(true);
        return yield* db.getPosition("pos-1");
      }),
    );
  }

  it("prices the direct SOL leg at the full live cycle price", async () => {
    const closed = await closeAttributed({
      solPriceUsd: 100,
      cycleSolPriceUsd: LIVE_SOL_PRICE,
    });
    expect(closed?.settlementCloseSolProceedsUsd).toBeCloseTo(LIVE_SOL_PRICE, 8);
    expect(closed?.settlementDirectLegProceedsUsd).toBeCloseTo(LIVE_SOL_PRICE, 8);
  });

  it("leaves the direct SOL leg unpriced when no live cycle price exists", async () => {
    const closed = await closeAttributed({ solPriceUsd: 100 });
    expect(closed?.settlementCloseSolProceedsUsd).toBeNull();
    expect(closed?.settlementDirectLegProceedsUsd).toBeNull();
  });
});

describe("manual prism close accounting (#620)", () => {
  const pos = makePosition({
    positionId: "pos-1",
    positionPubKey: "pos-1",
    depositedUsd: 100,
    entryOverheadUsd: 2,
    entrySolPriceUsd: ENTRY_SOL_PRICE,
  });
  const result = {
    withdrawnUsd: 110,
    sweptRewards: [],
  };
  // Close-cost knobs are required now: an unpriced close is stated as zero
  // cost here instead of leaning on a call-site fallback.
  const NO_CLOSE_COSTS = {
    runnerSwapCostPct: 0,
    feeCaptureHarvestCostUsd: 0,
    harvestTxCostUsdEst: 0,
  } as const;

  it("denominates the SOL twin at the supplied live exit price, USD unchanged", () => {
    const accounting = manualCloseAccounting(pos, result, {
      ...NO_CLOSE_COSTS,
      solPriceUsd: LIVE_SOL_PRICE,
    });
    expect(accounting.realizedPnlUsd).toBeCloseTo(10, 8);
    expect(accounting.realizedPnlSol).toBeCloseTo(110 / LIVE_SOL_PRICE - 1, 8);
  });

  it("nulls the SOL twin (USD kept) when the live exit price is unavailable", () => {
    const accounting = manualCloseAccounting(pos, result, NO_CLOSE_COSTS);
    expect(accounting.realizedPnlUsd).toBeCloseTo(10, 8);
    expect(accounting.realizedPnlSol).toBeNull();
  });
});
