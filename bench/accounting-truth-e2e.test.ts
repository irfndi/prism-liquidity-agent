/**
 * Accounting-truth E2E suite (R7): real SQLite (DbLive) through the actual
 * exit → settlement → finalize / orphan-sweep paths plus the hot-window depth
 * band diagnostic. Each test pins one money-truth bug found in live forensics:
 *
 *  1. Stale-zero post-close SPL delta falls back to the SDK snapshot and the
 *     full snapshot proceeds actualize the closed position.
 *  2. A single-sided exit no longer becomes n/a when the unused zero-amount
 *     leg's price lookup fails during a 429.
 *  3. An orphan-swept token from a recently closed position attributes back
 *     to that position and actualizes realized PnL within $0.01.
 *  4. Scan-vs-adapter mint disagreement attributes settlement jobs using the
 *     adapter's authoritative lbPair mints instead of dropping the group.
 *  5. A direct-leg exit-time price outage reprices from persisted atomics at
 *     settlement finalization.
 *  6. A chunk-remainder persistence failure keeps the group unconfirmed (no
 *     premature partial finalization, no uncredited orphan sweep).
 *  7. A mathematically empty hot-window depth band surfaces an explicit
 *     config conflict diagnostic (and rejects the lane explicitly).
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
import {
  persistSweptSettlementJobs,
  processSettlementJobs,
  sweepOrphanSettlements,
} from "../engine/autonomous-runtime.js";
import { measureWithdrawalDelta, priceExitLegs } from "../engine/adapter-service.js";
import { diagnoseEntryCapConflicts, formatEntryCapConflict } from "../engine/config-conflicts.js";
import { evaluateHotWindowEnter, type HotWindowConfig } from "../engine/hot-window.js";
import { entryCapShowWarning } from "../cli/config.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import type { DirectLegAtomics, SettlementJobRecord } from "../engine/types.js";
import { TEST_ZERO_HARVEST_GATE, asOwner, makePosition } from "./helpers.js";
import { ensureFakeShortfallBloodBinary } from "./fake-shortfall-blood-worker.js";

ensureFakeShortfallBloodBinary();

const WALLET = "WalletAccountingTruth111111111111111111111111";
const AGENT = "agent-e2e";
const POOL = "PoolAccountingTruth1111111111111111111111111";
const MEME_MINT = "MemeAccountingTruth111111111111111111111111";
const OTHER_MINT = "OtherAccountingTruth11111111111111111111111";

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

/** Extends the shared fixture with fields helpers.makePosition does not copy. */
function makeTestPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  return {
    ...makePosition(overrides),
    tokenXSymbol: overrides.tokenXSymbol ?? "SOL",
    tokenYSymbol: overrides.tokenYSymbol ?? "USDC",
    tokenXMint: overrides.tokenXMint ?? null,
    tokenYMint: overrides.tokenYMint ?? null,
    settlementDirectLegAtomicsJson: overrides.settlementDirectLegAtomicsJson ?? null,
  };
}

const noopStrategy: StrategyApi = {
  computeMetrics: () => {
    throw new Error("strategy metrics not used on exit-only paths");
  },
  checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
  computeBinUtilization: () => 1,
  computeFeeIlRatio: () => 1,
  recommendBinRange: (activeBinId: number) => ({
    lowerBinId: activeBinId - 10,
    upperBinId: activeBinId + 10,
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
    pendingFeeUsd: null,
    sweptRewards: [],
    ...overrides,
  };
}

function mockAdapter(overrides: Partial<AdapterApi> = {}): AdapterApi {
  // SAFETY: test fixture supplies every required AdapterApi method for the exit/settlement paths.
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
    enterPosition: () => Effect.fail(new Error("not used")),
    exitPosition: () => Effect.succeed(exitResult({ txSignature: "tx-exit" })),
    rebalancePosition: () =>
      Effect.succeed({ positionPubKey: "pos-pubkey", txSignatures: ["tx-rebalance"] }),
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

function makeJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-1",
    walletAddress: WALLET,
    agentInstanceId: AGENT,
    positionId: "pos-1",
    poolAddress: POOL,
    tokenMint: MEME_MINT,
    amountAtomic: "100000000",
    destinationAsset: "SOL",
    status: "confirmed",
    attempts: 1,
    nextRetryAt: null,
    txSignature: "sig-1",
    confirmedOutputAtomic: "1",
    outputUsd: 10,
    executionCostUsd: 0,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 9_999_999_999,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function runLiveExit(input: {
  db: DbApi;
  position: PositionRecord;
  exit: ExitResult;
  autonomous?: boolean;
  cycleSolPriceUsd?: number;
  pool?: {
    readonly activeBinId: number;
    readonly binStep: number;
    readonly tokenXSymbol: string;
    readonly tokenYSymbol: string;
    readonly tokenX: string;
    readonly tokenY: string;
    readonly currentPrice: number;
  };
}) {
  const trackedPositions = new Map<string, PositionRecord>([
    [input.position.positionId, input.position],
  ]);
  const pool = input.pool ?? {
    activeBinId: 5000,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "MEME",
    tokenX: SOL_MINT,
    tokenY: MEME_MINT,
    currentPrice: 1,
  };
  const adapter = mockAdapter({ exitPosition: () => Effect.succeed(input.exit) });
  return Effect.gen(function* () {
    yield* input.db.savePosition(input.position);
    return yield* executeLive(
      {
        runnerSwapCostPct: 0,
        feeCaptureHarvestCostUsd: 0,
        rugExitLossPct: 0.5,
        rugTokenBlockMs: 604_800_000,
        stablecoinMints: new Set<string>(),
        // Cost-free pin: this suite asserts the accounting identity (withdrawn −
        // deposit) across a price outage, not close economics — the modeled
        // close costs are covered by bench/pnl-accounting.test.ts.
        harvestGate: TEST_ZERO_HARVEST_GATE,
        adapter,
        strategy: noopStrategy,
        db: input.db,
        revenueConfigSvc,
        trackedPositions,
        entryPrep,
        solPriceUsd: input.cycleSolPriceUsd ?? 100,
        cycleSolPriceUsd: input.cycleSolPriceUsd ?? 100,
        entryStrategySpec: "spot" as const,
        ...(input.autonomous === true
          ? {
              autonomous: {
                mode: "live" as const,
                walletAddress: WALLET,
                agentInstanceId: AGENT,
                settlementMaxPendingMs: 600_000,
                settlementDustUsd: 0.1,
              },
            }
          : undefined),
      },
      { action: "EXIT", poolAddress: POOL, confidence: 0.9, reasoning: "exit" },
      pool,
    );
  });
}

function held(entries: ReadonlyArray<[string, bigint]>) {
  return new Map(entries.map(([mint, amountAtomic]) => [mint, { amountAtomic, decimals: 6 }]));
}

/** In-memory wallet + swap world for settlement processor E2E tests. */
function settlementRig(options: {
  readonly tokenPrices: Readonly<Record<string, number>>;
  readonly solPriceUsd: number;
  readonly initialTokens: ReadonlyMap<string, bigint>;
  readonly quoteShortfall?: ((amountAtomic: bigint) => number) | undefined;
  readonly decimals?: number | undefined;
}) {
  let nativeLamports = 2_000_000_000n;
  const tokens = new Map(options.initialTokens);
  const submits: Array<{ readonly amountAtomic: bigint }> = [];
  const decimals = options.decimals ?? 6;
  const adapter = mockAdapter({
    hasWallet: () => true,
    getWalletAddress: () => WALLET,
    getWalletHoldings: () =>
      Effect.succeed(
        new Map(
          [...tokens.entries()]
            .filter(([, amount]) => amount > 0n)
            .map(([mint, amount]) => [mint, { amountAtomic: amount, decimals }]),
        ),
      ),
    getTokenBalance: (mint: string) => Effect.succeed(tokens.get(mint) ?? 0n),
    getTokenPrices: (mints: ReadonlyArray<string>) =>
      Effect.succeed(
        Object.fromEntries(
          mints
            .filter((mint) => options.tokenPrices[mint] !== undefined)
            .map((mint) => [mint, options.tokenPrices[mint]!]),
        ),
      ),
    getTokenDecimals: () => Effect.succeed(decimals),
    getNativeSolBalance: () => Effect.sync(() => nativeLamports),
    quoteSwap: (request) =>
      Effect.sync(() => {
        const tokenPrice = options.tokenPrices[request.inputMint] ?? 0;
        const spotUsd = (Number(request.amountAtomic) / 10 ** decimals) * tokenPrice;
        const shortfall =
          options.quoteShortfall !== undefined ? options.quoteShortfall(request.amountAtomic) : 0;
        const outUsd = Math.max(0, spotUsd * (1 - shortfall));
        const outAmountAtomic = BigInt(Math.floor((outUsd / options.solPriceUsd) * 1e9));
        return {
          request,
          outAmountAtomic,
          minimumOutAmountAtomic: outAmountAtomic,
          priceImpactBps: 0,
          quotedAt: 1,
          route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
          rawQuote: {},
        };
      }),
    prepareSwap: (quote) =>
      Effect.succeed({
        quote,
        transactionBase64: "prepared",
        transactionFormat: "legacy" as const,
        preparedAt: 1,
      }),
    simulateSwap: () =>
      Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
    submitSwap: (prepared, onBroadcast) =>
      Effect.gen(function* () {
        if (onBroadcast) yield* onBroadcast(`sig-${submits.length + 1}`);
        const amount = prepared.quote.request.amountAtomic;
        tokens.set(
          prepared.quote.request.inputMint,
          (tokens.get(prepared.quote.request.inputMint) ?? 0n) - amount,
        );
        nativeLamports += prepared.quote.outAmountAtomic;
        submits.push({ amountAtomic: amount });
        return `sig-${submits.length}`;
      }),
  });
  return { adapter, tokens, submits, getNativeLamports: () => nativeLamports };
}

describe("accounting truth E2E (real SQLite)", () => {
  it("1) stale-zero SPL delta falls back to the SDK snapshot and actualizes full proceeds", async () => {
    // Field shape 2026-12-17 (SOL/HYPE): post-close holdings read served the
    // pre-close USDC balance, measuring an exact-zero delta against a positive
    // position snapshot. The snapshot fallback must preserve the full amount.
    const snapshotAtomic = "24377718"; // 24.377718 USDC
    const measured = measureWithdrawalDelta({
      beforeHeld: held([[USDC_MINT, 44_352_396n]]),
      afterHeld: held([[USDC_MINT, 44_352_396n]]),
      beforeNativeSol: 1n,
      afterNativeSol: 1n,
      mint: USDC_MINT,
      snapshotAmount: snapshotAtomic,
    });
    expect(measured).toEqual({ amountAtomic: snapshotAtomic, measured: false });
    const snapshotUsd = Number(snapshotAtomic) / 1e6;
    expect(snapshotUsd).toBeCloseTo(24.377718, 8);

    // Settlement actualization driven by the full snapshot proceeds (not the
    // zero delta): $30 deposit, $1 overhead, $0 direct leg, booked -$20 spot;
    // confirmed sale of the full 24.377718 USDC actualizes to
    // 24.377718 − 30 − 1 = −6.622282.
    const now = 1_000_000;
    const finalPosition = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.savePosition(
          makeTestPosition({
            positionId: "pos-stale-zero",
            positionPubKey: "pos-stale-zero-pk",
            poolAddress: POOL,
            tokenXMint: OTHER_MINT,
            tokenYMint: USDC_MINT,
            depositedUsd: 30,
            currentValueUsd: 30,
            entryOverheadUsd: 1,
            entrySolPriceUsd: 100,
            settlementCloseSolProceedsUsd: 0,
            settlementDirectLegProceedsUsd: 0,
            realizedPnlUsd: -20,
            realizedPnlSol: -0.2,
            closedAt: now - 1_000,
          }),
        );
        yield* db.savePositionEvent({
          id: "exit-stale-zero",
          poolAddress: POOL,
          positionPubKey: "pos-stale-zero-pk",
          positionId: "pos-stale-zero",
          event: "EXIT",
          valueUsd: 10,
          feesUsd: 0,
          price: 1,
          metadata: { modeledCostsUsd: 0, realizedPnlUsd: -20 },
          createdAt: now - 1_000,
        });
        const job = makeJob({
          id: "job-stale-zero",
          positionId: "pos-stale-zero",
          tokenMint: USDC_MINT,
          amountAtomic: snapshotAtomic,
          outputUsd: snapshotUsd,
          executionCostUsd: 0,
        });
        yield* db.saveSettlementJob(job);
        yield* processSettlementJobs({
          adapter: mockAdapter(),
          db,
          jobs: [job],
          mode: "live",
          now,
          maxSwapSlippageBps: 50,
          liveCloseTxCostUsd: 0,
          liveClaimTxCostUsd: 0,
          solPriceUsd: 100,
        });
        return yield* db.getPosition("pos-stale-zero");
      }),
    );
    expect(finalPosition?.realizedPnlUsd).toBeCloseTo(snapshotUsd - 30 - 1, 8);
    expect(finalPosition?.realizedPnlUsd).toBeCloseTo(-6.622282, 2);
  });

  it("2) unused zero-amount leg price outage does not null realized PnL on a single-sided exit", async () => {
    // Single-sided X exit: 5 TOK @ $0.50 = $2.50 gross; Y leg is exactly zero
    // and its price lookup failed during a 429. priceExitLegs must still price.
    const priced = priceExitLegs("5000000", "0", "0", "0", 6, 6, 0.5, undefined);
    expect(priced.withdrawnUsd).toBeCloseTo(2.5, 8);
    expect(priced.pendingFeeUsd).toBe(0);

    const finalPosition = await withDb((db) =>
      Effect.gen(function* () {
        const position = makeTestPosition({
          positionId: "pos-single-sided",
          positionPubKey: "pos-single-sided-pk",
          poolAddress: POOL,
          tokenXSymbol: "TOK",
          tokenYSymbol: "USDC",
          tokenXMint: OTHER_MINT,
          tokenYMint: USDC_MINT,
          depositedUsd: 3,
          currentValueUsd: 3,
          entryOverheadUsd: 0.5,
          entrySolPriceUsd: 100,
        });
        const exit = yield* runLiveExit({
          db,
          position,
          cycleSolPriceUsd: 100,
          pool: {
            activeBinId: 5000,
            binStep: 10,
            tokenXSymbol: "TOK",
            tokenYSymbol: "USDC",
            tokenX: OTHER_MINT,
            tokenY: USDC_MINT,
            currentPrice: 0.5,
          },
          exit: exitResult({
            withdrawnXAtomic: "5000000",
            withdrawnYAtomic: "0",
            tokenXMint: OTHER_MINT,
            tokenYMint: USDC_MINT,
            // net of $0.50 entry overhead: 2.50 gross − 0.50 = 2.00
            withdrawnUsd: 2,
            grossWithdrawnUsd: 2.5,
            entryOverheadUsd: 0.5,
            pendingFeeXAtomic: "0",
            pendingFeeYAtomic: "0",
            pendingFeeUsd: 0,
          }),
        });
        expect(exit.executed).toBe(true);
        return yield* db.getPosition("pos-single-sided");
      }),
    );
    // realized = withdrawn 2.00 − deposit 3.00 = −1.00 (non-null, not n/a)
    expect(finalPosition?.realizedPnlUsd).not.toBeNull();
    expect(finalPosition?.realizedPnlUsd).toBeCloseTo(-1, 8);
  });

  it("3) orphan settlement sweep attributes a recently closed position's stranded leg and credits realized PnL within $0.01", async () => {
    const now = 2_000_000;
    const rig = settlementRig({
      tokenPrices: { [SOL_MINT]: 100, [MEME_MINT]: 1 },
      solPriceUsd: 100,
      initialTokens: new Map([[MEME_MINT, 50_000_000n]]),
    });
    const outcome = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.savePosition(
          makeTestPosition({
            positionId: "pos-orphan-attr",
            positionPubKey: "pos-orphan-attr-pk",
            poolAddress: POOL,
            tokenXMint: MEME_MINT,
            tokenYMint: USDC_MINT,
            depositedUsd: 100,
            currentValueUsd: 100,
            entryOverheadUsd: 2,
            entrySolPriceUsd: 100,
            settlementCloseSolProceedsUsd: 0,
            settlementDirectLegProceedsUsd: 0,
            realizedPnlUsd: -30,
            realizedPnlSol: -0.3,
            closedAt: now - 1_000,
          }),
        );
        yield* db.savePositionEvent({
          id: "exit-orphan-attr",
          poolAddress: POOL,
          positionPubKey: "pos-orphan-attr-pk",
          positionId: "pos-orphan-attr",
          event: "EXIT",
          valueUsd: 70,
          feesUsd: 0,
          price: 1,
          metadata: { modeledCostsUsd: 0, realizedPnlUsd: -30 },
          createdAt: now - 1_000,
        });
        const swept = yield* sweepOrphanSettlements({
          adapter: rig.adapter,
          db,
          walletAddress: WALLET,
          agentInstanceId: AGENT,
          settlementMaxPendingMs: 600_000,
          settlementDustUsd: 0.1,
          now,
        });
        expect(swept).toHaveLength(1);
        expect(swept[0]?.positionId).toBe("pos-orphan-attr");
        expect(swept[0]?.poolAddress).toBe(POOL);
        const persisted = yield* persistSweptSettlementJobs(db, swept);
        yield* processSettlementJobs({
          adapter: rig.adapter,
          db,
          jobs: persisted,
          mode: "live",
          now: now + 1_000,
          maxSwapSlippageBps: 50,
          liveCloseTxCostUsd: 0,
          liveClaimTxCostUsd: 0,
          solPriceUsd: 100,
        });
        return {
          position: yield* db.getPosition("pos-orphan-attr"),
          jobs: yield* db.listSettlementJobs(WALLET, AGENT),
        };
      }),
    );
    // 50 MEME @ $1 spot → 0.5 SOL sale = $50 output; direct 0 − overhead 2 −
    // deposit 100 = −$52 actualized (was booked −$30).
    expect(outcome.position?.realizedPnlUsd).not.toBeNull();
    expect(outcome.position?.realizedPnlUsd).toBeCloseTo(-52, 2);
    expect(Math.abs((outcome.position?.realizedPnlUsd ?? 0) - -52)).toBeLessThanOrEqual(0.01);
    expect(outcome.jobs[0]?.finalizedAt).not.toBeNull();
    expect(outcome.jobs[0]?.realizedPnlUsd).toBeCloseTo(-52, 2);
  });

  it("4) scan-vs-adapter mint mismatch attributes settlement using the adapter mints", async () => {
    const ADAPTER_MINT = "AdapterAuthoritativeMint1111111111111111111";
    const rig = settlementRig({
      tokenPrices: { [SOL_MINT]: 125, [USDC_MINT]: 1, [ADAPTER_MINT]: 0.19 },
      solPriceUsd: 125,
      initialTokens: new Map([[ADAPTER_MINT, 100_000_000n]]),
    });
    const outcome = await withDb((db) =>
      Effect.gen(function* () {
        const position = makeTestPosition({
          positionId: "pos-mint-mismatch",
          positionPubKey: "pos-mint-mismatch-pk",
          poolAddress: POOL,
          tokenXSymbol: "SOL",
          tokenYSymbol: "USDC",
          tokenXMint: SOL_MINT,
          tokenYMint: USDC_MINT,
          depositedUsd: 100,
          currentValueUsd: 100,
          entryOverheadUsd: 3,
          entrySolPriceUsd: 100,
          realizedPnlUsd: null,
          realizedPnlSol: null,
        });
        const exit = yield* runLiveExit({
          db,
          position,
          autonomous: true,
          cycleSolPriceUsd: 125,
          pool: {
            activeBinId: 5000,
            binStep: 10,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            tokenX: SOL_MINT,
            tokenY: USDC_MINT,
            currentPrice: 100,
          },
          exit: exitResult({
            withdrawnXAtomic: "480000000",
            withdrawnYAtomic: "100000000", // 100 ADAPTER tokens (scan says USDC)
            tokenXMint: SOL_MINT,
            tokenYMint: ADAPTER_MINT,
            withdrawnUsd: 77,
            grossWithdrawnUsd: 80,
            entryOverheadUsd: 3,
            directLegProceedsUsd: 60,
            pendingFeeUsd: 0,
          }),
        });
        expect(exit.executed).toBe(true);
        const jobsAfterExit = yield* db.listSettlementJobs(WALLET, AGENT);
        const afterExitPosition = yield* db.getPosition("pos-mint-mismatch");
        yield* processSettlementJobs({
          adapter: rig.adapter,
          db,
          jobs: jobsAfterExit,
          mode: "live",
          now: Date.now() + 5_000,
          maxSwapSlippageBps: 50,
          liveCloseTxCostUsd: 0,
          liveClaimTxCostUsd: 0,
          solPriceUsd: 125,
        });
        return {
          jobsAfterExit,
          afterExitPosition,
          finalPosition: yield* db.getPosition("pos-mint-mismatch"),
        };
      }),
    );
    expect(outcome.jobsAfterExit).toHaveLength(1);
    expect(outcome.jobsAfterExit[0]?.tokenMint).toBe(ADAPTER_MINT);
    expect(outcome.afterExitPosition?.tokenYMint).toBe(ADAPTER_MINT);
    // 100 ADAPTER @ $0.19 = $19 output → 0.152 SOL (at $125). Direct $60.
    // realized = 60 + 19 − 3 overhead − 100 deposit = −$24 (actualized).
    expect(outcome.finalPosition?.realizedPnlUsd).toBeCloseTo(-24, 2);
  });

  it("5) direct-leg exit-time price outage reprices cleanly at settlement finalization", async () => {
    const rig = settlementRig({
      tokenPrices: { [SOL_MINT]: 100, [MEME_MINT]: 0.2, [USDC_MINT]: 1 },
      solPriceUsd: 100,
      initialTokens: new Map([[MEME_MINT, 100_000_000n]]),
    });
    const directAtomics: DirectLegAtomics = {
      nativeSolAtomic: "500000000", // 0.5 SOL
      legs: [],
      rewards: [],
    };
    const outcome = await withDb((db) =>
      Effect.gen(function* () {
        const position = makeTestPosition({
          positionId: "pos-direct-reprice",
          positionPubKey: "pos-direct-reprice-pk",
          poolAddress: POOL,
          tokenXSymbol: "SOL",
          tokenYSymbol: "MEME",
          tokenXMint: SOL_MINT,
          tokenYMint: MEME_MINT,
          depositedUsd: 100,
          currentValueUsd: 100,
          entryOverheadUsd: 2,
          entrySolPriceUsd: 100,
          realizedPnlUsd: null,
          realizedPnlSol: null,
        });
        const exit = yield* runLiveExit({
          db,
          position,
          autonomous: true,
          cycleSolPriceUsd: 100,
          pool: {
            activeBinId: 5000,
            binStep: 10,
            tokenXSymbol: "SOL",
            tokenYSymbol: "MEME",
            tokenX: SOL_MINT,
            tokenY: MEME_MINT,
            currentPrice: 0.2,
          },
          exit: exitResult({
            withdrawnXAtomic: "500000000",
            withdrawnYAtomic: "100000000",
            tokenXMint: SOL_MINT,
            tokenYMint: MEME_MINT,
            // Exit-time price outage: both USD fields null, atomics persisted.
            withdrawnUsd: null,
            grossWithdrawnUsd: null,
            entryOverheadUsd: 2,
            directLegProceedsUsd: null,
            directLegAtomics: directAtomics,
            pendingFeeUsd: null,
          }),
        });
        expect(exit.executed).toBe(true);
        const afterExit = yield* db.getPosition("pos-direct-reprice");
        const jobs = yield* db.listSettlementJobs(WALLET, AGENT);
        yield* processSettlementJobs({
          adapter: rig.adapter,
          db,
          jobs,
          mode: "live",
          now: Date.now() + 5_000,
          maxSwapSlippageBps: 50,
          liveCloseTxCostUsd: 0,
          liveClaimTxCostUsd: 0,
          solPriceUsd: 100,
        });
        return {
          afterExit,
          finalPosition: yield* db.getPosition("pos-direct-reprice"),
          jobsFinal: yield* db.listSettlementJobs(WALLET, AGENT),
        };
      }),
    );
    expect(outcome.afterExit?.settlementDirectLegProceedsUsd).toBeNull();
    expect(outcome.afterExit?.settlementDirectLegAtomicsJson).not.toBeNull();
    // Repriced at finalize: 0.5 SOL × $100 = $50; MEME sale 100 × $0.20 = $20.
    // realized = 50 + 20 − 2 overhead − 100 deposit = −$32.
    expect(outcome.finalPosition?.settlementDirectLegProceedsUsd).toBeCloseTo(50, 8);
    expect(outcome.finalPosition?.realizedPnlUsd).toBeCloseTo(-32, 2);
    expect(outcome.jobsFinal[0]?.finalizedAt).not.toBeNull();
  });

  it("6) chunk-remainder persistence failure blocks premature partial finalization", async () => {
    const FULL = 100_000_000n;
    const shortfallFraction = (amountAtomic: bigint) =>
      0.157 * (Number(amountAtomic) / Number(FULL));
    const rig = settlementRig({
      tokenPrices: { [SOL_MINT]: 100, [MEME_MINT]: 0.3, [USDC_MINT]: 1 },
      solPriceUsd: 100,
      initialTokens: new Map([[MEME_MINT, FULL]]),
      quoteShortfall: shortfallFraction,
    });
    const now = 3_000_000;
    const result = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.savePosition(
          makeTestPosition({
            positionId: "pos-chunk-guard",
            positionPubKey: "pos-chunk-guard-pk",
            poolAddress: POOL,
            tokenXMint: MEME_MINT,
            tokenYMint: USDC_MINT,
            depositedUsd: 100,
            currentValueUsd: 100,
            entryOverheadUsd: 2,
            entrySolPriceUsd: 100,
            settlementCloseSolProceedsUsd: 0,
            settlementDirectLegProceedsUsd: 0,
            realizedPnlUsd: null,
            realizedPnlSol: null,
          }),
        );
        const job = makeJob({
          id: "job-chunk-guard",
          positionId: "pos-chunk-guard",
          tokenMint: MEME_MINT,
          amountAtomic: FULL.toString(),
          status: "pending",
          attempts: 0,
          txSignature: null,
          confirmedOutputAtomic: null,
          outputUsd: null,
          executionCostUsd: null,
          nextRetryAt: null,
        });
        yield* db.saveSettlementJob(job);
        let failRemainder = true;
        const guardedDb: DbApi = {
          ...db,
          saveSettlementJob: (nextJob) =>
            failRemainder && nextJob.id.endsWith(":remainder")
              ? Effect.fail(new Error("simulated remainder persistence failure"))
              : db.saveSettlementJob(nextJob),
        };
        // First cycle: full quote breaches cap → 1/4 chunk sells, remainder
        // save fails → parent must stay unconfirmed (no finalization).
        const firstCycle = yield* processSettlementJobs({
          adapter: rig.adapter,
          db: guardedDb,
          jobs: [job],
          mode: "live",
          now,
          maxSwapSlippageBps: 50,
          settlementMaxImpactPct: 5,
          liveCloseTxCostUsd: 0,
          liveClaimTxCostUsd: 0,
          solPriceUsd: 100,
        });
        const afterFailPosition = yield* db.getPosition("pos-chunk-guard");
        const afterFailJobs = yield* db.listSettlementJobs(WALLET, AGENT);
        const submitsAfterFailure = rig.submits.map((s) => s.amountAtomic);
        const orphanJobs = yield* sweepOrphanSettlements({
          adapter: rig.adapter,
          db,
          walletAddress: WALLET,
          agentInstanceId: AGENT,
          settlementMaxPendingMs: 600_000,
          settlementDustUsd: 0.1,
          now: now + 500,
        });

        // Release persistence and let the retry queue the remainder, then sell.
        failRemainder = false;
        yield* processSettlementJobs({
          adapter: rig.adapter,
          db: guardedDb,
          jobs: afterFailJobs,
          mode: "live",
          now: now + 1_000,
          maxSwapSlippageBps: 50,
          settlementMaxImpactPct: 5,
          liveCloseTxCostUsd: 0,
          liveClaimTxCostUsd: 0,
          solPriceUsd: 100,
        });
        for (let cycle = 0; cycle < 12; cycle += 1) {
          const current = yield* db.listSettlementJobs(WALLET, AGENT);
          if (current.length > 0 && current.every((j) => j.status === "confirmed")) break;
          yield* processSettlementJobs({
            adapter: rig.adapter,
            db: guardedDb,
            jobs: current,
            mode: "live",
            now: now + 2_000 + cycle * 60_000,
            maxSwapSlippageBps: 50,
            settlementMaxImpactPct: 5,
            liveCloseTxCostUsd: 0,
            liveClaimTxCostUsd: 0,
            solPriceUsd: 100,
          });
        }
        return {
          firstCycle,
          afterFailPosition,
          afterFailJobs,
          submitsAfterFailure,
          orphanJobs,
          finalPosition: yield* db.getPosition("pos-chunk-guard"),
          finalJobs: yield* db.listSettlementJobs(WALLET, AGENT),
        };
      }),
    );
    // After the persistence failure: chunk sold once, remainder NOT saved, no
    // orphan sweep, and the position is NOT finalized on partial proceeds.
    expect(result.submitsAfterFailure).toEqual([FULL / 4n]);
    expect(result.firstCycle[0]?.status).toBe("retryable");
    expect(result.firstCycle[0]?.chunkRemainderAtomic).toBe((FULL * 3n) / 4n + "");
    expect(result.afterFailPosition?.realizedPnlUsd).toBeNull();
    expect(result.afterFailPosition?.closedAt).toBeNull();
    expect(result.afterFailJobs.filter((j) => j.id.endsWith(":remainder"))).toHaveLength(0);
    expect(result.orphanJobs).toHaveLength(0);
    // After persistence recovers, the remainder queues + sells and finalizes.
    expect(result.finalJobs.length).toBeGreaterThanOrEqual(2);
    expect(result.finalJobs.some((j) => j.id.endsWith(":remainder"))).toBe(true);
    expect(result.finalJobs.every((j) => j.status === "confirmed")).toBe(true);
    expect(result.finalPosition?.closedAt).not.toBeNull();
    const outputSum = result.finalJobs.reduce((sum, j) => sum + (j.outputUsd ?? 0), 0);
    expect(result.finalPosition?.realizedPnlUsd).toBeCloseTo(outputSum - 100 - 2, 8);
  });

  it("7) empty hot-window depth band triggers an explicit config conflict diagnostic", () => {
    const hotConfig: HotWindowConfig = {
      enabled: true,
      entrySizeUsd: 500,
      maxPoolTvlUsd: 1_000_000,
      minPoolTvlUsd: 600_000,
      printingRatio1h: 1,
      minSharePct: 0.001,
      maxSharePct: 0.05,
      holdMaxMs: 900_000,
      maxTripsPerDay: 100,
      dailyLossHaltUsd: 25,
      maxOpen: 3,
      lossReentryBlockMs: 1_000,
    };
    const conflicts = diagnoseEntryCapConflicts({
      minEntrySizeUsd: 0,
      maxEntrySizeUsd: 1_500,
      maxPerPoolAllocationPct: 0.15,
      hotWindowEnabled: true,
      hotWindowEntrySizeUsd: 500,
      hotWindowMinSharePct: 0.001,
      hotWindowMaxSharePct: 0.05,
      hotWindowMinPoolTvlUsd: 600_000,
      hotWindowMaxPoolTvlUsd: 1_000_000,
    });
    const conflict = conflicts.find((c) => c.code === "hot-window-empty-depth-band");
    expect(conflict).toBeDefined();
    expect(conflict!.message).toContain("empty hot-window depth band");
    expect(conflict!.message).toContain("$500000.00");
    expect(conflict!.message).toContain("$600000.00");
    expect(formatEntryCapConflict(conflict!)).toContain("needs user approval");

    const enter = evaluateHotWindowEnter({
      config: hotConfig,
      feeTvlRatio1h: 5,
      tvlUsd: 700_000,
    });
    expect(enter.qualify).toBe(false);
    expect(enter.rejectReason).toContain("empty hot-window depth band");

    const warning = entryCapShowWarning({
      rawEnv: {
        HOT_WINDOW_ENABLED: "true",
        HOT_WINDOW_ENTRY_SIZE_USD: "500",
        HOT_WINDOW_MIN_SHARE_PCT: "0.001",
        HOT_WINDOW_MAX_POOL_TVL_USD: "1000000",
        HOT_WINDOW_MIN_POOL_TVL_USD: "600000",
      },
      dotEnv: new Map<string, string>(),
      toml: new Map<string, string>(),
      db: new Map<string, string>(),
    });
    expect(warning).not.toBeNull();
    expect(warning).toContain("empty hot-window depth band");
  });
});
