/**
 * Unresolved live ENTER (review r4989255690).
 *
 * Failure modes enumerated before the code:
 * - an ENTER whose transaction was BROADCAST but whose landing could not be
 *   established is reported as a plain failure: the engine rolls back the funded
 *   prep swaps as `retryable`, so the next cycle re-buys and duplicates the
 *   on-chain position;
 * - the same unknown ENTER does not freeze the rest of the cycle, so a second
 *   pool entry can spend the SOL the first (possibly landed) entry already used;
 * - a DEFINITE failure (nothing broadcast, or a proven expiry) must keep the
 *   existing rollback path — pending verification is only for the ambiguous case.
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
import { positionEnterErrorFrom } from "../engine/errors.js";
import { unresolvedOnConfirmFailure } from "../engine/tx-landing-ports.js";
import {
  AdapterError,
  PositionEnterError,
  TxConfirmError,
  TxUnresolvedError,
} from "../engine/errors.js";
import { SOL_MINT } from "../engine/constants.js";
import { TEST_HARVEST_GATE, asOwner } from "./helpers.js";

const WALLET = "WalletUnresolvedEnter11111111111111111111111";
const AGENT = "agent-unresolved";
const POOL = "PoolUnresolvedEnter1111111111111111111111111";
const MEME_MINT = "MemeUnresolvedEnter11111111111111111111111";
const POSITION_PUBKEY = "PositionUnresolvedEnter11111111111111111111";

const autonomous = {
  mode: "live" as const,
  walletAddress: WALLET,
  agentInstanceId: AGENT,
  settlementMaxPendingMs: 600_000,
  settlementDustUsd: 0.1,
};

const noopStrategy: StrategyApi = {
  computeMetrics: () => {
    throw new Error("strategy metrics not used on entry-only paths");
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

function mockAdapter(overrides: Partial<AdapterApi> = {}): AdapterApi {
  // SAFETY: the fixture supplies every required AdapterApi method below; the
  // cast only narrows the literal to the service interface.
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
    exitPosition: () => Effect.fail(new Error("not used")),
    rebalancePosition: () => Effect.fail(new Error("not used")),
    claimFees: () => Effect.fail(new Error("not used")),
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

const pool = {
  activeBinId: 5000,
  binStep: 10,
  tokenXSymbol: "SOL",
  tokenYSymbol: "MEME",
  tokenX: SOL_MINT,
  tokenY: MEME_MINT,
  currentPrice: 1,
};

async function runEnter(
  db: DbApi,
  enterPosition: AdapterApi["enterPosition"],
  trackedPositions = new Map<string, PositionRecord>(),
) {
  return Effect.runPromise(
    asOwner<Effect.Effect<{ executed: boolean; pendingVerification?: boolean }, never>>(
      executeLive(
        {
          runnerSwapCostPct: 0,
          feeCaptureHarvestCostUsd: 0,
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          harvestGate: TEST_HARVEST_GATE,
          adapter: mockAdapter({ enterPosition }),
          strategy: noopStrategy,
          db,
          revenueConfigSvc,
          trackedPositions,
          entryPrep,
          solPriceUsd: 100,
          cycleSolPriceUsd: 100,
          entryStrategySpec: "spot" as const,
          autonomous,
        },
        {
          action: "ENTER",
          poolAddress: POOL,
          confidence: 0.9,
          reasoning: "enter",
          positionSizeUsd: 20,
        },
        pool,
      ),
    ),
  );
}

async function withDb<T>(fn: (db: DbApi) => Promise<T>): Promise<T> {
  return Effect.runPromise(
    asOwner<Effect.Effect<T, Error, never>>(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* Effect.promise(() => fn(db));
      }).pipe(Effect.provide(DbLive(":memory:"))),
    ),
  );
}

describe("unresolved live ENTER", () => {
  it("persists pending verification instead of rolling back", async () => {
    await withDb(async (db) => {
      const result = await runEnter(db, () =>
        Effect.fail(
          new PositionEnterError({
            message: "Transaction sig-enter unresolved — it may still land",
            poolAddress: POOL,
            positionPubKey: POSITION_PUBKEY,
            outcome: "unknown",
            stage: "confirm",
            submittedTxSignature: "sig-enter",
          }),
        ),
      );
      expect(result.executed).toBe(false);
      expect(result.pendingVerification).toBe(true);

      const operations = await Effect.runPromise(
        asOwner<
          Effect.Effect<
            ReadonlyArray<{ operationType: string; status: string; txSignature: string | null }>,
            Error,
            never
          >
        >(db.listExecutionOperations(WALLET, AGENT)),
      );
      const entry = operations.find((operation) => operation.operationType === "entry");
      // Durable "may still land": never `retryable` (which would re-fund and
      // duplicate the entry), and the submitted signature is retained.
      expect(entry?.status).toBe("submitted");
      expect(entry?.txSignature).toBe("sig-enter");
      // No rollback operation was persisted.
      expect(operations.some((operation) => operation.operationType === "rollback")).toBe(false);
    });
  });

  it("keeps the definite-failure path free of pending verification", async () => {
    await withDb(async (db) => {
      const result = await runEnter(db, () =>
        Effect.fail(new Error("pre-flight rejected: insufficient token balance")),
      );
      expect(result.executed).toBe(false);
      expect(result.pendingVerification).toBeUndefined();
      const operations = await Effect.runPromise(
        asOwner<
          Effect.Effect<ReadonlyArray<{ operationType: string; status: string }>, Error, never>
        >(db.listExecutionOperations(WALLET, AGENT)),
      );
      const entry = operations.find((operation) => operation.operationType === "entry");
      expect(entry?.status).not.toBe("submitted");
    });
  });

  it("recognizes an ambiguous ENTER wrapped in the production AdapterError", async () => {
    // The live adapter wraps the structural outcome (`AdapterError.cause`), so
    // checking only the outer error sent an ambiguous funded ENTER down the
    // definite-failure path: rollback + retry duplicated the entry.
    await withDb(async (db) => {
      const result = await runEnter(db, () =>
        Effect.fail(
          new AdapterError({
            message: "Failed to enter position: Transaction sig-wrapped unresolved",
            poolAddress: POOL,
            cause: new PositionEnterError({
              message: "Transaction sig-wrapped unresolved — it may still land",
              poolAddress: POOL,
              positionPubKey: POSITION_PUBKEY,
              outcome: "unknown",
              stage: "confirm",
              submittedTxSignature: "sig-wrapped",
            }),
          }),
        ),
      );
      expect(result.executed).toBe(false);
      expect(result.pendingVerification).toBe(true);
      const operations = await Effect.runPromise(
        asOwner<
          Effect.Effect<
            ReadonlyArray<{ operationType: string; status: string; txSignature: string | null }>,
            Error,
            never
          >
        >(db.listExecutionOperations(WALLET, AGENT)),
      );
      const entry = operations.find((operation) => operation.operationType === "entry");
      expect(entry?.status).toBe("submitted");
      expect(entry?.txSignature).toBe("sig-wrapped");
      expect(operations.some((operation) => operation.operationType === "rollback")).toBe(false);
    });
  });
});

describe("positionEnterErrorFrom", () => {
  const enterError = new PositionEnterError({
    message: "unresolved",
    poolAddress: POOL,
    positionPubKey: POSITION_PUBKEY,
    outcome: "unknown",
    stage: "confirm",
    submittedTxSignature: "sig-chain",
  });

  it("unwraps AdapterError and Effect-style cause chains", () => {
    expect(positionEnterErrorFrom(enterError)).toBe(enterError);
    expect(
      positionEnterErrorFrom(new AdapterError({ message: "wrapped", cause: enterError })),
    ).toBe(enterError);
    expect(
      positionEnterErrorFrom(
        new Error("outer", { cause: new AdapterError({ message: "inner", cause: enterError }) }),
      ),
    ).toBe(enterError);
  });

  it("ignores untyped errors and self-referential cause cycles", () => {
    expect(positionEnterErrorFrom(new Error("plain failure"))).toBeNull();
    interface CyclicError {
      cause?: CyclicError;
    }
    const cyclic: CyclicError = {};
    cyclic.cause = cyclic;
    expect(positionEnterErrorFrom(cyclic)).toBeNull();
  });
});

describe("confirmation-read failure classification", () => {
  // After SUBMISSION, an RPC read failure cannot prove non-execution: the
  // adapter must surface it as unresolved (with the signature), never as a
  // retryable pre-submission failure.
  it("classifies a post-submission read failure as unresolved", () => {
    const failure = unresolvedOnConfirmFailure(
      "sig-confirm",
      new Error("getSignatureStatuses failed"),
    );
    expect(failure).toBeInstanceOf(TxUnresolvedError);
    if (failure instanceof TxUnresolvedError) {
      expect(failure.signature).toBe("sig-confirm");
      expect(failure.message).toContain("getSignatureStatuses failed");
    }
  });

  it("keeps proven expiry and proven execution failure definite", () => {
    const expired = new TxConfirmError({
      message: "expired",
      signature: "sig-expired",
      reason: "expired",
    });
    const failed = new TxConfirmError({
      message: "failed",
      signature: "sig-failed",
      reason: "execution_failed",
    });
    expect(unresolvedOnConfirmFailure("sig-expired", expired)).toBe(expired);
    expect(unresolvedOnConfirmFailure("sig-failed", failed)).toBe(failed);
    expect(
      unresolvedOnConfirmFailure(
        "sig-timeout",
        new TxConfirmError({ message: "timeout", signature: "sig-timeout", reason: "timeout" }),
      ),
    ).toBeInstanceOf(TxUnresolvedError);
  });
});
