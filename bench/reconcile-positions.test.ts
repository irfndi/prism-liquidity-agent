import { describe, it, expect, vi } from "vitest";
import { Effect, Layer } from "effect";
import { DbService } from "../engine/services.js";
import { DbLive } from "../engine/db-service.js";
import { reconcilePositions } from "../engine/program.js";
import type { AdapterApi, MemoryApi } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  forgetUnpersistedPendingEnter,
  rememberUnpersistedPendingEnter,
} from "../engine/pending-enter-context.js";
import { makePool } from "./helpers.js";

function run<T, E, R>(effect: Effect.Effect<T, E, R>, layer: Layer.Layer<R, never, never>): T {
  return Effect.runSync(Effect.provide(effect, layer));
}

function makeMockAdapter(overrides: Partial<AdapterApi> = {}): AdapterApi {
  return {
    hasWallet: () => true,
    getWalletAddress: () => "Wallet111111111111111111111111111111111111111",
    getWalletBalanceUsd: () => Effect.succeed(0),
    getWalletHoldings: () =>
      Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
    getNativeSolBalance: () => Effect.succeed(0n),
    getTokenBalance: () => Effect.succeed(0n),
    getTokenPrices: () => Effect.succeed({}),
    getTokenDecimals: () => Effect.succeed(6),
    getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
    quoteSwapUSDCForToken: () => Effect.fail(new Error("not implemented")),
    swapUSDCForToken: () => Effect.fail(new Error("not implemented")),
    getPoolState: () => Effect.fail(new Error("not implemented")),
    getBinArray: () => Effect.fail(new Error("not implemented")),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () => Effect.fail(new Error("not implemented")),
    enterPosition: () => Effect.fail(new Error("not implemented")),
    exitPosition: () => Effect.fail(new Error("not implemented")),
    rebalancePosition: () => Effect.fail(new Error("not implemented")),
    claimFees: () => Effect.fail(new Error("not implemented")),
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
    ...overrides,
  };
}

function makeMockMemory(): MemoryApi {
  return {
    initialize: () => Effect.void,
    upsert: () => Effect.void,
    getRelevantContext: () => Effect.succeed([]),
    pruneExpired: () => Effect.succeed(0),
    recordOutcome: () => Effect.void,
  };
}

function makePosition(poolAddress: string, positionPubKey: string | null): PositionRecord {
  return {
    positionId: positionPubKey ?? `paper-${poolAddress}`,
    poolAddress,
    positionPubKey,
    depositedUsd: 1000,
    currentValueUsd: 1000,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    activeBinId: 5000,
    lowerBinId: 4980,
    upperBinId: 5020,
    timestamp: Date.now(),
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: Date.now(),
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt: null,
    entrySignalTimestamp: null,
    entrySignalSnapshotId: null,
    entryPriceUsd: null,
    entryAmountXUsd: null,
    entryAmountYUsd: null,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    closedAt: null,
    realizedPnlUsd: null,
  };
}

describe("reconcilePositions — integration", () => {
  it("closes the ledger for tracked positions that no longer exist on-chain", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.succeed([]),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();
        trackedPositions.set("pubkey1", makePosition("pool1", "pubkey1"));
        trackedPositions.set("pubkey2", makePosition("pool2", "pubkey2"));

        yield* db.savePosition(makePosition("pool1", "pubkey1"));
        yield* db.savePosition(makePosition("pool2", "pubkey2"));

        const reconciled = yield* reconcilePositions(adapter, db, memory, trackedPositions, [
          "pool1",
          "pool2",
        ]);

        expect(reconciled.succeeded).toBe(true);
        expect(trackedPositions.has("pubkey1")).toBe(false);
        expect(trackedPositions.has("pubkey2")).toBe(false);

        const all = yield* db.getAllPositions();
        expect(all).toHaveLength(0);
        const closed = yield* db.getClosedPositions();
        expect(closed).toHaveLength(2);
        expect(closed.every((position) => position.realizedPnlUsd === null)).toBe(true);
        const events = yield* db.getPositionEvents("pool1");
        expect(
          events.some(
            (event) =>
              event.event === "EXIT_ATTEMPT" &&
              event.metadata?.includes("resolution_attempt") &&
              event.metadata?.includes("chain_absent"),
          ),
        ).toBe(true);
      }),
      dbLayer,
    );
  });

  it("keeps an existing position open and preserves its ledger range when the tail is unknown", () => {
    const dbLayer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pos = makePosition("pool1", "pubkey1");
        const trackedPositions = new Map<string, PositionRecord>([[pos.positionId, pos]]);
        yield* db.savePosition(pos);

        const reconciled = yield* reconcilePositions(
          makeMockAdapter({
            getAllWalletPositions: () =>
              Effect.succeed([
                {
                  poolAddress: "pool1",
                  positionPubKey: "pubkey1",
                  lowerBinId: null,
                  upperBinId: null,
                },
              ]),
          }),
          db,
          makeMockMemory(),
          trackedPositions,
          ["pool1"],
        );

        expect(reconciled.succeeded).toBe(true);
        expect(trackedPositions.get(pos.positionId)).toMatchObject({
          lowerBinId: 4980,
          upperBinId: 5020,
        });
        expect(yield* db.getPosition(pos.positionId)).toMatchObject({
          lowerBinId: 4980,
          upperBinId: 5020,
          closedAt: null,
        });
        expect(yield* db.getClosedPositions()).toHaveLength(0);
      }),
      dbLayer,
    );
  });

  it("resolves a pending close only when an authoritative chain read proves absence", () => {
    const dbLayer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pos = makePosition("pool1", "pubkey1");
        const sibling = makePosition("pool1", "pubkey2");
        yield* db.savePosition(pos);
        yield* db.savePosition(sibling);
        yield* db.markClosePendingVerification(pos.positionId, 123);
        const trackedPositions = new Map<string, PositionRecord>([[sibling.positionId, sibling]]);
        const reconciled = yield* reconcilePositions(
          makeMockAdapter({
            getAllWalletPositions: () =>
              Effect.succeed([
                {
                  poolAddress: "pool1",
                  positionPubKey: "pubkey2",
                  lowerBinId: 4980,
                  upperBinId: 5020,
                },
              ]),
          }),
          db,
          makeMockMemory(),
          trackedPositions,
          ["pool1"],
        );
        expect(reconciled.succeeded).toBe(true);
        expect(yield* db.getPendingCloseVerificationPositions()).toEqual([]);
        const closed = yield* db.getPosition(pos.positionId);
        expect(closed?.closedAt).not.toBeNull();
        expect(closed?.realizedPnlUsd).toBeNull();
        expect(trackedPositions.has(sibling.positionId)).toBe(true);
        const events = yield* db.getPositionEvents("pool1");
        expect(
          events.some(
            (event) =>
              event.event === "EXIT_ATTEMPT" &&
              event.metadata?.includes("resolution_attempt") &&
              event.metadata?.includes("chain_absent") &&
              event.metadata?.includes("pricing"),
          ),
        ).toBe(true);
      }),
      dbLayer,
    );
  });

  it("keeps a pending close unresolved when the database close fails", () => {
    const dbLayer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pos = makePosition("pool1", "pubkey1");
        yield* db.savePosition(pos);
        yield* db.markClosePendingVerification(pos.positionId, 123);
        const failingDb = {
          ...db,
          closePosition: () => Effect.fail(new Error("disk full")),
        };
        yield* reconcilePositions(
          makeMockAdapter({ getAllWalletPositions: () => Effect.succeed([]) }),
          failingDb,
          makeMockMemory(),
          new Map<string, PositionRecord>(),
          ["pool1"],
        );
        expect(yield* db.getPendingCloseVerificationPositions()).toEqual([pos.positionId]);
        expect(yield* db.getPosition(pos.positionId)).not.toBeNull();
        const events = yield* db.getPositionEvents("pool1");
        expect(
          events.some(
            (event) =>
              event.event === "EXIT_ATTEMPT" && event.metadata?.includes("resolution_attempt"),
          ),
        ).toBe(true);
      }),
      dbLayer,
    );
  });

  it("keeps a pending close unresolved when resolution metadata cannot be persisted", () => {
    const dbLayer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pos = makePosition("pool1", "pubkey1");
        yield* db.savePosition(pos);
        yield* db.markClosePendingVerification(pos.positionId, 123);
        const failingDb = {
          ...db,
          savePositionEvent: () => Effect.fail(new Error("disk full")),
        };
        yield* reconcilePositions(
          makeMockAdapter({ getAllWalletPositions: () => Effect.succeed([]) }),
          failingDb,
          makeMockMemory(),
          new Map<string, PositionRecord>(),
          ["pool1"],
        );
        expect(yield* db.getPendingCloseVerificationPositions()).toEqual([pos.positionId]);
        expect((yield* db.getPosition(pos.positionId))?.closedAt).toBeNull();
      }),
      dbLayer,
    );
  });

  it("restores a pending position when the chain proves it still exists", () => {
    const dbLayer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pos = makePosition("pool1", "pubkey1");
        yield* db.savePosition(pos);
        yield* db.markClosePendingVerification(pos.positionId, 123);
        const trackedPositions = new Map<string, PositionRecord>();
        const reconciled = yield* reconcilePositions(
          makeMockAdapter({
            getAllWalletPositions: () =>
              Effect.succeed([
                {
                  poolAddress: "pool1",
                  positionPubKey: "pubkey1",
                  lowerBinId: 4980,
                  upperBinId: 5020,
                },
              ]),
          }),
          db,
          makeMockMemory(),
          trackedPositions,
          ["pool1"],
        );
        expect(reconciled.succeeded).toBe(true);
        expect(yield* db.getPendingCloseVerificationPositions()).toEqual([]);
        expect(trackedPositions.has(pos.positionId)).toBe(true);
        expect(yield* db.getAllPositions()).toHaveLength(1);
      }),
      dbLayer,
    );
  });

  it("leaves a pending close unresolved on RPC failure or Data API omission", () => {
    const dbLayer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const pos = makePosition("pool1", "pubkey1");
        yield* db.savePosition(pos);
        yield* db.markClosePendingVerification(pos.positionId, 123);
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.fail(new Error("RPC timeout")),
          getWalletPositionsFromDatapi: () => Effect.succeed([]),
        });
        const reconciled = yield* reconcilePositions(
          adapter,
          db,
          makeMockMemory(),
          new Map<string, PositionRecord>(),
          ["pool1"],
        );
        expect(reconciled.succeeded).toBe(true);
        expect(yield* db.getPendingCloseVerificationPositions()).toEqual([pos.positionId]);
        expect(yield* db.getAllPositions()).toEqual([]);
      }),
      dbLayer,
    );
  });

  it("does not delete positions on RPC failure", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.fail(new Error("RPC timeout")),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();
        trackedPositions.set("pubkey1", makePosition("pool1", "pubkey1"));

        yield* db.savePosition(makePosition("pool1", "pubkey1"));

        const reconciled = yield* reconcilePositions(adapter, db, memory, trackedPositions, [
          "pool1",
        ]);

        expect(reconciled.succeeded).toBe(false);
        expect(trackedPositions.has("pubkey1")).toBe(true);

        const all = yield* db.getAllPositions();
        expect(all).toHaveLength(1);
      }),
      dbLayer,
    );
  });

  it("syncs a tracked position's range when the same on-chain position has drifted", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        // The on-chain position kept its pubkey but its range moved (e.g. an
        // atomic rebalance whose confirmation errored after landing).
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "pool1",
                positionPubKey: "pubkey1",
                lowerBinId: 4990,
                upperBinId: 5030,
              },
            ]),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();
        trackedPositions.set("pubkey1", makePosition("pool1", "pubkey1"));

        yield* db.savePosition(makePosition("pool1", "pubkey1"));

        const reconciled = yield* reconcilePositions(adapter, db, memory, trackedPositions, [
          "pool1",
        ]);

        expect(reconciled.succeeded).toBe(true);
        const tracked = trackedPositions.get("pubkey1")!;
        expect(tracked.positionPubKey).toBe("pubkey1");
        expect(tracked.lowerBinId).toBe(4990);
        expect(tracked.upperBinId).toBe(5030);
        // Identity + accounting fields are untouched by the range sync.
        expect(tracked.depositedUsd).toBe(1000);

        const all = yield* db.getAllPositions();
        expect(all).toHaveLength(1);
        expect(all[0]!.lowerBinId).toBe(4990);
        expect(all[0]!.upperBinId).toBe(5030);
      }),
      dbLayer,
    );
  });

  it("removes a tracked position whose pubkey vanished and discovers its replacement", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        // pubkey1 is gone from the wallet while a different pubkey now exists
        // on the same pool — per-pubkey matching treats the first as an
        // external close and the second as a new discovery. Ranges are never
        // copied across distinct pubkeys.
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "pool1",
                positionPubKey: "some-other-pubkey",
                lowerBinId: 4990,
                upperBinId: 5030,
              },
            ]),
          getPoolState: () =>
            Effect.succeed({
              address: "pool1",
              tokenX: "SOL",
              tokenY: "USDC",
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              tvlUsd: 100_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
              apr: 60,
              activeBinId: 5000,
              binStep: 10,
              currentPrice: 150,
              timestamp: Date.now(),
            }),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();
        trackedPositions.set("pubkey1", makePosition("pool1", "pubkey1"));

        yield* db.savePosition(makePosition("pool1", "pubkey1"));

        yield* reconcilePositions(adapter, db, memory, trackedPositions, ["pool1"]);

        expect(trackedPositions.has("pubkey1")).toBe(false);
        const discovered = trackedPositions.get("some-other-pubkey")!;
        expect(discovered.positionPubKey).toBe("some-other-pubkey");
        expect(discovered.lowerBinId).toBe(4990);
        expect(discovered.upperBinId).toBe(5030);
        // The discovered position starts with clean accounting — nothing was
        // carried over from the removed row.
        expect(discovered.depositedUsd).toBe(0);
        expect(discovered.cumulativeFeesClaimedUsd).toBe(0);
      }),
      dbLayer,
    );
  });

  it("discovers external positions in watched pools", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "external-pool",
                positionPubKey: "external-pubkey",
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPoolState: () =>
            Effect.succeed({
              address: "external-pool",
              tokenX: "SOL",
              tokenY: "USDC",
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              tvlUsd: 100_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
              apr: 60,
              activeBinId: 5000,
              binStep: 10,
              currentPrice: 150,
              timestamp: Date.now(),
            }),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();

        // Watched-pool adoption is independent of the external-adoption flag:
        // passing false must not block a scan-set pool.
        yield* reconcilePositions(adapter, db, memory, trackedPositions, ["external-pool"], false);

        expect(trackedPositions.has("external-pubkey")).toBe(true);

        const all = yield* db.getAllPositions();
        expect(all).toHaveLength(1);
        const first = all[0];
        expect(first).toBeDefined();
        if (first) {
          expect(first.poolAddress).toBe("external-pool");
          expect(first.positionPubKey).toBe("external-pubkey");
        }
      }),
      dbLayer,
    );
  });

  it("adopts an external position on an unwatched pool by default", () => {
    const dbLayer = DbLive(":memory:");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      run(
        Effect.gen(function* () {
          const db = yield* DbService;
          const adapter = makeMockAdapter({
            getAllWalletPositions: () =>
              Effect.succeed([
                {
                  poolAddress: "unwatched-pool",
                  positionPubKey: "adopted-external-pubkey",
                  lowerBinId: 4980,
                  upperBinId: 5020,
                },
              ]),
            getPoolState: () =>
              Effect.succeed({
                address: "unwatched-pool",
                tokenX: "SOL",
                tokenY: "USDC",
                tokenXSymbol: "SOL",
                tokenYSymbol: "USDC",
                tvlUsd: 100_000,
                volume24hUsd: 30_000,
                fees24hUsd: 300,
                apr: 60,
                activeBinId: 5000,
                binStep: 10,
                currentPrice: 150,
                timestamp: Date.now(),
              }),
          });
          const memory = makeMockMemory();
          const trackedPositions = new Map<string, PositionRecord>();

          // No adoption argument: the default (true) adopts any-pool externals.
          yield* reconcilePositions(adapter, db, memory, trackedPositions, ["watched-pool"]);

          expect(trackedPositions.has("adopted-external-pubkey")).toBe(true);
          const all = yield* db.getAllPositions();
          expect(all).toHaveLength(1);
          expect(all[0]?.poolAddress).toBe("unwatched-pool");
          expect(all[0]?.positionPubKey).toBe("adopted-external-pubkey");
        }),
        dbLayer,
      );
      const adoptionWarns = warnSpy.mock.calls.filter(([message]) =>
        String(message ?? "").includes("adopted external position"),
      );
      expect(adoptionWarns).toHaveLength(1);
      expect(String(adoptionWarns[0]?.[0] ?? "")).toContain("pool not in scan set");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not re-admit a reaped-empty position while its tombstone is active", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        // The reaped-empty ghost remains in the wallet's on-chain set (rent
        // reclaim failed), so getAllWalletPositions still returns it.
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "external-pool",
                positionPubKey: "ghost-pubkey",
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
        });
        // An ACTIVE tombstone (set by the empty-reap path in executeLive).
        yield* db.setMetadata(
          "reaped_empty:ghost-pubkey",
          String(Date.now() + 24 * 60 * 60 * 1000),
        );
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();

        yield* reconcilePositions(adapter, db, memory, trackedPositions, ["external-pool"]);

        // The ghost must NOT be re-added to tracking or the ledger.
        expect(trackedPositions.has("ghost-pubkey")).toBe(false);
        const all = yield* db.getAllPositions();
        expect(all).toHaveLength(0);
      }),
      dbLayer,
    );
  });

  it("re-admits a reaped-empty position once its tombstone has expired", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "external-pool",
                positionPubKey: "refilled-pubkey",
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPoolState: () =>
            Effect.succeed({
              address: "external-pool",
              tokenX: "SOL",
              tokenY: "USDC",
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              tvlUsd: 100_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
              apr: 60,
              activeBinId: 5000,
              binStep: 10,
              currentPrice: 150,
              timestamp: Date.now(),
            }),
        });
        // EXPIRED tombstone: a later legitimate refill must be re-admitted.
        yield* db.setMetadata("reaped_empty:refilled-pubkey", String(Date.now() - 1));
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();

        yield* reconcilePositions(adapter, db, memory, trackedPositions, ["external-pool"]);

        expect(trackedPositions.has("refilled-pubkey")).toBe(true);
      }),
      dbLayer,
    );
  });

  it("skips discovery for pools not in watchlist when external adoption is disabled, warning once", () => {
    const dbLayer = DbLive(":memory:");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      run(
        Effect.gen(function* () {
          const db = yield* DbService;
          const adapter = makeMockAdapter({
            getAllWalletPositions: () =>
              Effect.succeed([
                {
                  poolAddress: "unwatched-pool",
                  positionPubKey: "unadopted-external-pubkey",
                  lowerBinId: 4980,
                  upperBinId: 5020,
                },
              ]),
          });
          const upserted: string[] = [];
          const memory: MemoryApi = {
            ...makeMockMemory(),
            upsert: (entry) => {
              upserted.push(entry.content);
              return Effect.void;
            },
          };
          const trackedPositions = new Map<string, PositionRecord>();

          yield* reconcilePositions(adapter, db, memory, trackedPositions, ["watched-pool"], false);
          // Second cycle: the skip warning must not re-fire for the same pubkey.
          yield* reconcilePositions(adapter, db, memory, trackedPositions, ["watched-pool"], false);

          expect(trackedPositions.has("unadopted-external-pubkey")).toBe(false);

          const all = yield* db.getAllPositions();
          expect(all).toHaveLength(0);
          expect(
            upserted.filter((content) => content.includes("unadopted-external-pubkey")),
          ).toHaveLength(1);
        }),
        dbLayer,
      );
      const skipWarns = warnSpy.mock.calls.filter(([message]) =>
        String(message ?? "").includes("unadopted-external-pubkey"),
      );
      expect(skipWarns).toHaveLength(1);
      expect(String(skipWarns[0]?.[0] ?? "")).toContain("RECONCILE_ADOPT_EXTERNAL_POSITIONS=false");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("marks approved external positions unresolved when pool state cannot be fetched", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "unresolved-pool",
                positionPubKey: "external-pubkey",
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPoolState: () => Effect.fail(new Error("pool unavailable")),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();

        const result = yield* reconcilePositions(adapter, db, memory, trackedPositions, [
          "unresolved-pool",
        ]);

        expect(result.succeeded).toBe(true);
        expect(result.unresolvedPoolAddresses.has("unresolved-pool")).toBe(true);
        expect(trackedPositions.has("external-pubkey")).toBe(false);
      }),
      dbLayer,
    );
  });

  it("preserves entry context when reconciling the engine's own pending ENTER", () => {
    // Regression (discussion r4989862917): an ENTER that landed after its
    // confirmation timed out was adopted as a zero-basis EXTERNAL row, losing
    // the cost basis, lane and entry signal. The pending context is matched by
    // position pubkey before external adoption.
    const dbLayer = DbLive(":memory:");
    const pubkey = "pending-enter-pubkey";
    const context = {
      poolAddress: "pending-enter-pool",
      positionPubKey: pubkey,
      signature: "synthetic-enter-signature",
      depositedUsd: 42.5,
      positionMode: "launch",
      launchRunner: true,
      entryPriceUsd: 123.45,
      entryDipOffsetBins: -5,
      entrySolPriceUsd: 100,
      entrySignalTimestamp: 1_700_000_000_000,
      entrySignalSnapshotId: 7,
      activeBinId: 5_000,
      quotePriceUsd: 150,
      entryStrategySpec: "bidask",
      tpLadderJson: '[{"targetPct":0.15,"fraction":1}]',
      invalidationStopPrice: 99.5,
      createdAtMs: 1_700_000_001_000,
    };
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(`pending-enter:${pubkey}`, JSON.stringify(context));
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "pending-enter-pool",
                positionPubKey: pubkey,
                lowerBinId: 4_990,
                upperBinId: 5_010,
              },
            ]),
          getPoolState: () =>
            Effect.succeed(
              makePool({
                address: "pending-enter-pool",
                tokenYPriceUsd: 150,
              }),
            ),
        });
        const trackedPositions = new Map<string, PositionRecord>();
        const result = yield* reconcilePositions(adapter, db, makeMockMemory(), trackedPositions, [
          "pending-enter-pool",
        ]);
        expect(result.succeeded).toBe(true);
        const pos = trackedPositions.get(pubkey);
        expect(pos).toBeDefined();
        expect(pos!.depositedUsd).toBe(42.5);
        expect(pos!.entryPriceUsd).toBe(123.45);
        expect(pos!.entrySolPriceUsd).toBe(100);
        expect(pos!.positionMode).toBe("launch");
        // Dispatcher-captured runner provenance survives the ambiguous landing.
        expect(pos!.launchRunner).toBe(true);
        expect(pos!.launchRunnerSteps).toBe(0);
        expect(pos!.launchRunnerAnchorPrice).toBe(123.45);
        expect(pos!.entrySignalTimestamp).toBe(1_700_000_000_000);
        expect(pos!.entrySignalSnapshotId).toBe(7);
        expect(pos!.timestamp).toBe(1_700_000_001_000);
        expect(pos!.entryDistribution).toBe("bidask");
        expect(pos!.valuationAnchorValueUsd).toBe(42.5);
        expect(pos!.redistributionAnchorBinId).toBe(5_000);
        // The configured exit policy survives the ambiguous landing: without it
        // the position could never run the ladder the direct path saved
        // (discussion r4990058673).
        expect(pos!.tpLadderJson).toBe('[{"targetPct":0.15,"fraction":1}]');
        expect(pos!.invalidationStopPrice).toBe(99.5);
        // The deposit legs were never observed: they stay unknown, never a
        // fabricated split.
        expect(pos!.entryAmountXUsd).toBeNull();
        expect(pos!.entryAmountYUsd).toBeNull();
        // One-shot: the context must not survive adoption.
        const raw = yield* db.getMetadata(`pending-enter:${pubkey}`);
        expect(raw).toBe("");
      }),
      dbLayer,
    );
  });

  it("does not mark a normal dip-offset pending ENTER as a launch runner", () => {
    // A normal TA/TP-rearm entry carries a dip offset but no runner
    // provenance; reconcile must not re-derive launchRunner from the dip.
    const dbLayer = DbLive(":memory:");
    const pubkey = "normal-pending-pubkey";
    const context = {
      poolAddress: "normal-pending-pool",
      positionPubKey: pubkey,
      signature: "synthetic-normal-signature",
      depositedUsd: 25,
      positionMode: null,
      launchRunner: false,
      entryPriceUsd: 10,
      entryDipOffsetBins: -5,
      entrySolPriceUsd: 100,
      entrySignalTimestamp: null,
      entrySignalSnapshotId: null,
      activeBinId: 5_000,
      quotePriceUsd: 100,
      entryStrategySpec: "spot",
      tpLadderJson: null,
      invalidationStopPrice: null,
      createdAtMs: 1_700_000_001_000,
    };
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(`pending-enter:${pubkey}`, JSON.stringify(context));
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "normal-pending-pool",
                positionPubKey: pubkey,
                lowerBinId: 4_990,
                upperBinId: 5_010,
              },
            ]),
          getPoolState: () =>
            Effect.succeed(
              makePool({
                address: "normal-pending-pool",
                tokenYPriceUsd: 100,
              }),
            ),
        });
        const trackedPositions = new Map<string, PositionRecord>();
        const result = yield* reconcilePositions(adapter, db, makeMockMemory(), trackedPositions, [
          "normal-pending-pool",
        ]);
        expect(result.succeeded).toBe(true);
        const pos = trackedPositions.get(pubkey);
        expect(pos).toBeDefined();
        expect(pos!.positionMode).toBeNull();
        expect(pos!.launchRunner).toBeNull();
        expect(pos!.launchRunnerSteps).toBeNull();
        expect(pos!.launchRunnerAnchorPrice).toBeNull();
      }),
      dbLayer,
    );
  });

  it("still adopts an unrelated position with a zero basis", () => {
    const dbLayer = DbLive(":memory:");
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        // A pending context for ANOTHER pubkey must not leak its basis.
        yield* db.setMetadata(
          "pending-enter:other-pending-pubkey",
          JSON.stringify({
            poolAddress: "external-pool",
            positionPubKey: "other-pending-pubkey",
            signature: null,
            depositedUsd: 99,
            positionMode: null,
            entryPriceUsd: 1,
            entryDipOffsetBins: null,
            entrySolPriceUsd: null,
            entrySignalTimestamp: null,
            entrySignalSnapshotId: null,
            activeBinId: 5_000,
            quotePriceUsd: null,
            entryStrategySpec: null,
            createdAtMs: Date.now(),
          }),
        );
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "external-pool",
                positionPubKey: "truly-external",
                lowerBinId: 4_980,
                upperBinId: 5_020,
              },
            ]),
          getPoolState: () => Effect.succeed(makePool({ address: "external-pool" })),
        });
        const trackedPositions = new Map<string, PositionRecord>();
        yield* reconcilePositions(adapter, db, makeMockMemory(), trackedPositions, [
          "external-pool",
        ]);
        expect(trackedPositions.get("truly-external")?.depositedUsd).toBe(0);
      }),
      dbLayer,
    );
  });

  it("parses a legacy pending context without the exit-policy fields", () => {
    // The tpLadder/invalidation fields were added later: an older row must keep
    // its basis (fields default to null) instead of parsing as external.
    const dbLayer = DbLive(":memory:");
    const pubkey = "legacy-pending-pubkey";
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(
          `pending-enter:${pubkey}`,
          JSON.stringify({
            poolAddress: "legacy-pending-pool",
            positionPubKey: pubkey,
            signature: null,
            depositedUsd: 12,
            positionMode: null,
            entryPriceUsd: 10,
            entryDipOffsetBins: null,
            entrySolPriceUsd: null,
            entrySignalTimestamp: null,
            entrySignalSnapshotId: null,
            activeBinId: 5_000,
            quotePriceUsd: null,
            entryStrategySpec: null,
            createdAtMs: 1_700_000_001_000,
          }),
        );
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "legacy-pending-pool",
                positionPubKey: pubkey,
                lowerBinId: 4_990,
                upperBinId: 5_010,
              },
            ]),
          getPoolState: () => Effect.succeed(makePool({ address: "legacy-pending-pool" })),
        });
        const trackedPositions = new Map<string, PositionRecord>();
        yield* reconcilePositions(adapter, db, makeMockMemory(), trackedPositions, [
          "legacy-pending-pool",
        ]);
        const pos = trackedPositions.get(pubkey);
        expect(pos?.depositedUsd).toBe(12);
        expect(pos?.tpLadderJson).toBeNull();
        expect(pos?.invalidationStopPrice).toBeNull();
      }),
      dbLayer,
    );
  });

  it("holds the pool unresolved when the pending-context lookup FAILS", () => {
    // Regression (discussion r4990058677): a failed getMetadata read was treated
    // as proof that no context exists, saving a zero-basis external row on top of
    // a real basis already in the database.
    const dbLayer = DbLive(":memory:");
    const pubkey = "lookup-failed-pubkey";
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(
          `pending-enter:${pubkey}`,
          JSON.stringify({
            poolAddress: "lookup-failed-pool",
            positionPubKey: pubkey,
            signature: "synthetic",
            depositedUsd: 33,
            positionMode: null,
            entryPriceUsd: 10,
            entryDipOffsetBins: null,
            entrySolPriceUsd: null,
            entrySignalTimestamp: null,
            entrySignalSnapshotId: null,
            activeBinId: 5_000,
            quotePriceUsd: null,
            entryStrategySpec: null,
            tpLadderJson: null,
            invalidationStopPrice: null,
            createdAtMs: Date.now(),
          }),
        );
        const failingReads = {
          ...db,
          getMetadata: () => Effect.fail(new Error("database busy")),
        };
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "lookup-failed-pool",
                positionPubKey: pubkey,
                lowerBinId: 4_990,
                upperBinId: 5_010,
              },
            ]),
          getPoolState: () => Effect.succeed(makePool({ address: "lookup-failed-pool" })),
        });
        const trackedPositions = new Map<string, PositionRecord>();
        const result = yield* reconcilePositions(
          adapter,
          failingReads,
          makeMockMemory(),
          trackedPositions,
          ["lookup-failed-pool"],
        );
        expect(trackedPositions.has(pubkey)).toBe(false);
        expect(result.unresolvedPoolAddresses.has("lookup-failed-pool")).toBe(true);
        // The stored context is untouched, so the next healthy pass still owns it.
        const raw = yield* db.getMetadata(`pending-enter:${pubkey}`);
        expect(raw).toContain('"depositedUsd":33');
      }),
      dbLayer,
    );
  });

  it("keeps the pending context when the adopted row cannot be saved", () => {
    // Regression (discussion r4990058678): a swallowed savePosition failure
    // still cleared the pending context, so a restart adopted the position with
    // a zero basis (the row existed only in the in-memory map).
    const dbLayer = DbLive(":memory:");
    const pubkey = "unsaved-pending-pubkey";
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(
          `pending-enter:${pubkey}`,
          JSON.stringify({
            poolAddress: "unsaved-pending-pool",
            positionPubKey: pubkey,
            signature: "synthetic",
            depositedUsd: 21,
            positionMode: null,
            entryPriceUsd: 10,
            entryDipOffsetBins: null,
            entrySolPriceUsd: null,
            entrySignalTimestamp: null,
            entrySignalSnapshotId: null,
            activeBinId: 5_000,
            quotePriceUsd: null,
            entryStrategySpec: null,
            tpLadderJson: null,
            invalidationStopPrice: null,
            createdAtMs: Date.now(),
          }),
        );
        const unsavable = {
          ...db,
          savePosition: () => Effect.fail(new Error("disk full")),
        };
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "unsaved-pending-pool",
                positionPubKey: pubkey,
                lowerBinId: 4_990,
                upperBinId: 5_010,
              },
            ]),
          getPoolState: () => Effect.succeed(makePool({ address: "unsaved-pending-pool" })),
        });
        const trackedPositions = new Map<string, PositionRecord>();
        const result = yield* reconcilePositions(
          adapter,
          unsavable,
          makeMockMemory(),
          trackedPositions,
          ["unsaved-pending-pool"],
        );
        expect(result.succeeded).toBe(true);
        expect(trackedPositions.get(pubkey)?.depositedUsd).toBe(21);
        const raw = yield* db.getMetadata(`pending-enter:${pubkey}`);
        expect(raw).toContain('"depositedUsd":21');
      }),
      dbLayer,
    );
  });

  it("retries the pending ENTER upsert on the next healthy reconcile", () => {
    // Regression (discussion r4990206903): a failed adoption upsert left the
    // position tracked only in memory while the tracked branch never retried
    // the write (unchanged range + resolved symbols take the no-write path), so
    // the ledger row stayed absent until an unrelated save — which never
    // finishes the adoption either. A healthy reconcile must retry the upsert,
    // then clear the one-shot context and record the confirmation.
    const dbLayer = DbLive(":memory:");
    const pubkey = "retried-pending-pubkey";
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(
          `pending-enter:${pubkey}`,
          JSON.stringify({
            poolAddress: "retried-pending-pool",
            positionPubKey: pubkey,
            signature: "synthetic",
            depositedUsd: 17,
            positionMode: "launch",
            entryPriceUsd: 3,
            entryDipOffsetBins: null,
            entrySolPriceUsd: null,
            entrySignalTimestamp: null,
            entrySignalSnapshotId: null,
            activeBinId: 5_000,
            quotePriceUsd: null,
            entryStrategySpec: null,
            tpLadderJson: null,
            invalidationStopPrice: null,
            createdAtMs: Date.now(),
          }),
        );
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "retried-pending-pool",
                positionPubKey: pubkey,
                lowerBinId: 4_990,
                upperBinId: 5_010,
              },
            ]),
          getPoolState: () => Effect.succeed(makePool({ address: "retried-pending-pool" })),
        });
        const trackedPositions = new Map<string, PositionRecord>();
        const unsavable = {
          ...db,
          savePosition: () => Effect.fail(new Error("disk full")),
        };
        yield* reconcilePositions(adapter, unsavable, makeMockMemory(), trackedPositions, [
          "retried-pending-pool",
        ]);
        expect(trackedPositions.get(pubkey)?.depositedUsd).toBe(17);
        expect(yield* db.getPosition(pubkey)).toBeNull();

        const confirmed: string[] = [];
        const memory: MemoryApi = {
          ...makeMockMemory(),
          upsert: (entry) => {
            confirmed.push(entry.content);
            return Effect.void;
          },
        };
        // Storage recovered; the position is already in memory, so it takes the
        // TRACKED branch — the retry must live there.
        const second = yield* reconcilePositions(adapter, db, memory, trackedPositions, [
          "retried-pending-pool",
        ]);
        expect(second.succeeded).toBe(true);
        expect(second.unresolvedPoolAddresses.size).toBe(0);
        expect((yield* db.getPosition(pubkey))?.depositedUsd).toBe(17);
        // One-shot context cleared and the adoption confirmation recorded.
        expect(yield* db.getMetadata(`pending-enter:${pubkey}`)).toBe("");
        expect(
          confirmed.some((content) => content.includes(`${pubkey}`) && content.includes("adopted")),
        ).toBe(true);
      }),
      dbLayer,
    );
  });

  it("retries a failed pending-ENTER lookup even when the pool left the scan set", () => {
    // Regression (discussion r4990206898): the failed lookup marked the pool
    // unresolved, but the next reconcile input came only from the scan sets, so
    // a launch-only pool was never retried — with external adoption off the
    // guard skipped it before the lookup. A stored pending-ENTER context is
    // unfinished adoption and must keep its pool in the reconcile input.
    const dbLayer = DbLive(":memory:");
    const pubkey = "lookup-retry-pubkey";
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(
          `pending-enter:${pubkey}`,
          JSON.stringify({
            poolAddress: "launch-only-pool",
            positionPubKey: pubkey,
            signature: "synthetic",
            depositedUsd: 33,
            positionMode: "launch",
            entryPriceUsd: 2,
            entryDipOffsetBins: -4,
            entrySolPriceUsd: null,
            entrySignalTimestamp: null,
            entrySignalSnapshotId: null,
            activeBinId: 5_000,
            quotePriceUsd: null,
            entryStrategySpec: null,
            tpLadderJson: null,
            invalidationStopPrice: null,
            createdAtMs: Date.now(),
          }),
        );
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "launch-only-pool",
                positionPubKey: pubkey,
                lowerBinId: 4_990,
                upperBinId: 5_010,
              },
            ]),
          getPoolState: () => Effect.succeed(makePool({ address: "launch-only-pool" })),
        });
        const failingReads = {
          ...db,
          getMetadata: (key: string) =>
            key.startsWith("pending-enter:")
              ? Effect.fail(new Error("database busy"))
              : db.getMetadata(key),
        };
        const trackedPositions = new Map<string, PositionRecord>();
        // The caller's scan set does NOT contain the pool (it rotated out).
        const first = yield* reconcilePositions(
          adapter,
          failingReads,
          makeMockMemory(),
          trackedPositions,
          [],
          false,
        );
        expect(first.unresolvedPoolAddresses.has("launch-only-pool")).toBe(true);
        expect(trackedPositions.has(pubkey)).toBe(false);

        // Storage recovered, and the pool is STILL outside the scan set. The
        // stored context alone must put it back in the reconcile input.
        const second = yield* reconcilePositions(
          adapter,
          db,
          makeMockMemory(),
          trackedPositions,
          [],
          false,
        );
        expect(second.succeeded).toBe(true);
        expect(trackedPositions.get(pubkey)?.depositedUsd).toBe(33);
        expect((yield* db.getPosition(pubkey))?.depositedUsd).toBe(33);
      }),
      dbLayer,
    );
  });
  it("adopts from the in-memory context when the first durable write failed, and retries it", () => {
    // Regression (discussion r4990058680): a failed pending-context write was
    // suppressed, so the landed position was adopted as a zero-basis external
    // row. The context stays available in memory and the durable write is
    // retried at reconcile.
    const dbLayer = DbLive(":memory:");
    const pubkey = "memory-pending-pubkey";
    const context = {
      poolAddress: "memory-pending-pool",
      positionPubKey: pubkey,
      signature: "synthetic-memory-signature",
      depositedUsd: 64,
      positionMode: "launch",
      launchRunner: true,
      entryPriceUsd: 7,
      entryDipOffsetBins: -3,
      entrySolPriceUsd: 120,
      entrySignalTimestamp: null,
      entrySignalSnapshotId: null,
      activeBinId: 5_000,
      quotePriceUsd: null,
      entryStrategySpec: "spot" as const,
      tpLadderJson: null,
      invalidationStopPrice: null,
      createdAtMs: 1_700_000_002_000,
    };
    forgetUnpersistedPendingEnter(pubkey);
    rememberUnpersistedPendingEnter(context);
    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "memory-pending-pool",
                positionPubKey: pubkey,
                lowerBinId: 4_990,
                upperBinId: 5_010,
              },
            ]),
          getPoolState: () => Effect.succeed(makePool({ address: "memory-pending-pool" })),
        });
        const trackedPositions = new Map<string, PositionRecord>();
        yield* reconcilePositions(adapter, db, makeMockMemory(), trackedPositions, [
          "memory-pending-pool",
        ]);
        const pos = trackedPositions.get(pubkey);
        expect(pos?.depositedUsd).toBe(64);
        expect(pos?.positionMode).toBe("launch");
        // The retry persisted the context, then the successful adoption cleared it.
        const raw = yield* db.getMetadata(`pending-enter:${pubkey}`);
        expect(raw).toBe("");
      }),
      dbLayer,
    );
    forgetUnpersistedPendingEnter(pubkey);
  });

  // ─── Data API add-only fallback ─────────────────────────────────────────────
  // getWalletPositionsFromDatapi is consulted ONLY when the authoritative
  // on-chain read fails. Its contract: it may discover and add NEW external
  // positions, but it must NEVER delete or range-sync an existing tracked
  // position (the Data API is a delayed third-party view that can lag/omit).

  it("falls back to the Data API and discovers a new external position when the chain read fails", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.fail(new Error("RPC 429")),
          getWalletPositionsFromDatapi: () =>
            Effect.succeed([
              {
                poolAddress: "external-pool",
                positionPubKey: "external-pubkey",
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPoolState: () =>
            Effect.succeed({
              address: "external-pool",
              tokenX: "SOL",
              tokenY: "USDC",
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              tvlUsd: 100_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
              apr: 60,
              activeBinId: 5000,
              binStep: 10,
              currentPrice: 150,
              timestamp: Date.now(),
            }),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();

        const result = yield* reconcilePositions(adapter, db, memory, trackedPositions, [
          "external-pool",
        ]);

        // The Data API fallback succeeded, so the reconcile is not a failure.
        expect(result.succeeded).toBe(true);
        expect(trackedPositions.has("external-pubkey")).toBe(true);
        const discovered = trackedPositions.get("external-pubkey")!;
        expect(discovered.lowerBinId).toBe(4980);
        expect(discovered.upperBinId).toBe(5020);
      }),
      dbLayer,
    );
  });

  it("persists the chain-absent tombstone before the close clears the pending marker", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const base = yield* DbService;
        const stale = {
          ...makePosition("pool1", "stale-pubkey"),
          closePendingVerificationAt: Date.now(),
        };
        yield* base.savePosition(stale);
        yield* base.markClosePendingVerification("stale-pubkey", stale.closePendingVerificationAt);
        const order: string[] = [];
        const db = {
          ...base,
          setMetadata: (key: string, value: string) =>
            Effect.gen(function* () {
              if (key.startsWith("chain_absent_pubkey:")) order.push("tombstone");
              yield* base.setMetadata(key, value);
            }),
          closePosition: (positionId: string, usd: number | null, sol?: number | null) =>
            Effect.gen(function* () {
              order.push("close");
              yield* base.closePosition(positionId, usd, sol);
            }),
        };
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.fail(new Error("RPC 429")),
          // The Data API lags and still lists nothing new; the pending row is
          // resolved by the direct absence probe.
          getWalletPositionsFromDatapi: () => Effect.succeed([]),
          getPositionAccountExists: () => Effect.succeed(false),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>([["stale-pubkey", stale]]);

        const result = yield* reconcilePositions(adapter, db, memory, trackedPositions, ["pool1"]);

        expect(result.succeeded).toBe(true);
        expect(order).toEqual(["tombstone", "close"]);
        expect(trackedPositions.has("stale-pubkey")).toBe(false);
        const tombstone = yield* base.getMetadata("chain_absent_pubkey:stale-pubkey");
        expect(tombstone).not.toBeNull();
      }),
      dbLayer,
    );
  });

  it("never re-adopts a Data API row its own direct probe proved absent", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const stale = {
          ...makePosition("pool1", "stale-pubkey"),
          closePendingVerificationAt: Date.now(),
        };
        yield* db.savePosition(stale);
        yield* db.markClosePendingVerification("stale-pubkey", stale.closePendingVerificationAt);
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.fail(new Error("RPC 429")),
          // The Data API still lists the pending row that the direct probe
          // disproves below (the feed lags); adoption must ignore it.
          getWalletPositionsFromDatapi: () =>
            Effect.succeed([
              {
                poolAddress: "pool1",
                positionPubKey: "stale-pubkey",
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPositionAccountExists: () => Effect.succeed(false),
          getPoolState: () =>
            Effect.succeed({
              address: "pool1",
              tokenX: "SOL",
              tokenY: "USDC",
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              tvlUsd: 100_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
              apr: 60,
              activeBinId: 5000,
              binStep: 10,
              currentPrice: 150,
              timestamp: Date.now(),
            }),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>([["stale-pubkey", stale]]);

        const result = yield* reconcilePositions(adapter, db, memory, trackedPositions, ["pool1"]);

        expect(result.succeeded).toBe(true);
        expect(trackedPositions.has("stale-pubkey")).toBe(false);
        const all = yield* db.getAllPositions();
        expect(all.some((position) => position.positionPubKey === "stale-pubkey")).toBe(false);

        // Next reconcile pass: the pending marker is gone, but the Data API
        // still lists the same stale row. Absence evidence must outlive the
        // pass that proved it — otherwise the stale row reopens the ledger
        // with a zero basis.
        const second = yield* reconcilePositions(adapter, db, memory, trackedPositions, ["pool1"]);
        expect(second.succeeded).toBe(true);
        expect(trackedPositions.has("stale-pubkey")).toBe(false);
        const afterSecond = yield* db.getAllPositions();
        expect(afterSecond.some((position) => position.positionPubKey === "stale-pubkey")).toBe(
          false,
        );

        // Both feeds failing keeps the tombstone in place.
        const bothFail = makeMockAdapter({
          getAllWalletPositions: () => Effect.fail(new Error("RPC 429")),
          getWalletPositionsFromDatapi: () => Effect.fail(new Error("Data API 503")),
          getPositionAccountExists: () => Effect.succeed(false),
        });
        const failed = yield* reconcilePositions(bothFail, db, memory, trackedPositions, ["pool1"]);
        expect(failed.succeeded).toBe(false);
        expect(trackedPositions.has("stale-pubkey")).toBe(false);

        // A FRESH chain read showing the pubkey present is the only evidence
        // that clears the tombstone and allows re-adoption.
        const chainPresent = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "pool1",
                positionPubKey: "stale-pubkey",
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPositionAccountExists: () => Effect.succeed(true),
          getPoolState: () =>
            Effect.succeed({
              address: "pool1",
              tokenX: "SOL",
              tokenY: "USDC",
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              tvlUsd: 100_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
              apr: 60,
              activeBinId: 5000,
              binStep: 10,
              currentPrice: 150,
              timestamp: Date.now(),
            }),
        });
        const readmitted = yield* reconcilePositions(chainPresent, db, memory, trackedPositions, [
          "pool1",
        ]);
        expect(readmitted.succeeded).toBe(true);
        expect(trackedPositions.has("stale-pubkey")).toBe(true);
      }),
      dbLayer,
    );
  });

  it("never removes a tracked position when the Data API omits it (add-only)", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        // Chain read fails; the Data API crawl returns a PARTIAL view that
        // omits pubkey1 (stale/transient). The tracked position must survive —
        // a Data API feed must never drive a deletion.
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.fail(new Error("RPC 429")),
          getWalletPositionsFromDatapi: () =>
            Effect.succeed([
              {
                poolAddress: "pool2",
                positionPubKey: "pubkey2",
                lowerBinId: 4900,
                upperBinId: 5100,
              },
            ]),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();
        trackedPositions.set("pubkey1", makePosition("pool1", "pubkey1"));

        yield* db.savePosition(makePosition("pool1", "pubkey1"));

        const result = yield* reconcilePositions(adapter, db, memory, trackedPositions, [
          "pool1",
          "pool2",
        ]);

        expect(result.succeeded).toBe(true);
        // pubkey1 is NOT deleted even though the Data API omitted it.
        expect(trackedPositions.has("pubkey1")).toBe(true);
        const all = yield* db.getAllPositions();
        expect(all.some((p) => p.positionPubKey === "pubkey1")).toBe(true);
      }),
      dbLayer,
    );
  });

  it("never range-syncs a tracked position from the Data API (chain-only sync)", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.fail(new Error("RPC 429")),
          // Data API reports a DIFFERENT (stale) range for the tracked
          // position under the same pubkey. The tracked record must keep its
          // authoritative range — the Data API path must not mutate it.
          getWalletPositionsFromDatapi: () =>
            Effect.succeed([
              {
                poolAddress: "pool1",
                positionPubKey: "pubkey1",
                lowerBinId: 9990,
                upperBinId: 9999,
              },
            ]),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();
        trackedPositions.set("pubkey1", makePosition("pool1", "pubkey1"));

        yield* db.savePosition(makePosition("pool1", "pubkey1"));

        const result = yield* reconcilePositions(adapter, db, memory, trackedPositions, ["pool1"]);

        expect(result.succeeded).toBe(true);
        const tracked = trackedPositions.get("pubkey1")!;
        expect(tracked.lowerBinId).toBe(4980); // unchanged (authoritative)
        expect(tracked.upperBinId).toBe(5020);
        const all = yield* db.getAllPositions();
        expect(all[0]!.lowerBinId).toBe(4980);
        expect(all[0]!.upperBinId).toBe(5020);
      }),
      dbLayer,
    );
  });

  it("keeps current behavior when the Data API fallback is unavailable", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        // No getWalletPositionsFromDatapi on the adapter (e.g. a mock that does
        // not implement it) — the chain failure degrades exactly as before.
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.fail(new Error("RPC timeout")),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();
        trackedPositions.set("pubkey1", makePosition("pool1", "pubkey1"));

        yield* db.savePosition(makePosition("pool1", "pubkey1"));

        const result = yield* reconcilePositions(adapter, db, memory, trackedPositions, ["pool1"]);

        expect(result.succeeded).toBe(false);
        expect(trackedPositions.has("pubkey1")).toBe(true);
        const all = yield* db.getAllPositions();
        expect(all).toHaveLength(1);
      }),
      dbLayer,
    );
  });

  it("does not consult the Data API when the chain read succeeds", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        let datapiConsulted = false;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () => Effect.succeed([]),
          getWalletPositionsFromDatapi: () => {
            datapiConsulted = true;
            return Effect.succeed([]);
          },
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();
        trackedPositions.set("pubkey1", makePosition("pool1", "pubkey1"));

        yield* db.savePosition(makePosition("pool1", "pubkey1"));

        const result = yield* reconcilePositions(adapter, db, memory, trackedPositions, ["pool1"]);

        expect(result.succeeded).toBe(true);
        // Chain-only path: the Data API is never consulted when chain is healthy.
        expect(datapiConsulted).toBe(false);
        // Chain reports empty → pubkey1 is genuinely gone → removed (authoritative).
        expect(trackedPositions.has("pubkey1")).toBe(false);
      }),
      dbLayer,
    );
  });

  it("never adopts a scan-set external position in paper mode", () => {
    const dbLayer = DbLive(":memory:");

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "external-pool",
                positionPubKey: "paper-leak-pubkey",
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPoolState: () =>
            Effect.succeed({
              address: "external-pool",
              tokenX: "SOL",
              tokenY: "USDC",
              tokenXSymbol: "SOL",
              tokenYSymbol: "USDC",
              tvlUsd: 100_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
              apr: 60,
              activeBinId: 5000,
              binStep: 10,
              currentPrice: 150,
              timestamp: Date.now(),
            }),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>();

        // Scan-set pool + adoption on, but paperMode=true must block the leak.
        yield* reconcilePositions(
          adapter,
          db,
          memory,
          trackedPositions,
          ["external-pool"],
          true,
          true,
        );

        expect(trackedPositions.has("paper-leak-pubkey")).toBe(false);
        expect(yield* db.getAllPositions()).toHaveLength(0);
      }),
      dbLayer,
    );
  });

  it("rewrites a mint-prefix stored symbol from the pool's resolved symbol", () => {
    const dbLayer = DbLive(":memory:");
    const mintX = "6GmA11111111111111111111111111111111111111";

    run(
      Effect.gen(function* () {
        const db = yield* DbService;
        const stored = { ...makePosition("pool1", "pubkey1"), tokenXSymbol: mintX.slice(0, 4) };
        const adapter = makeMockAdapter({
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                poolAddress: "pool1",
                positionPubKey: "pubkey1",
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPoolState: () =>
            Effect.succeed({
              address: "pool1",
              tokenX: mintX,
              tokenY: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
              tokenXSymbol: "STONK",
              tokenYSymbol: "USDC",
              tvlUsd: 100_000,
              volume24hUsd: 30_000,
              fees24hUsd: 300,
              apr: 60,
              activeBinId: 5000,
              binStep: 10,
              currentPrice: 150,
              timestamp: Date.now(),
            }),
        });
        const memory = makeMockMemory();
        const trackedPositions = new Map<string, PositionRecord>([[stored.positionId, stored]]);
        yield* db.savePosition(stored);

        yield* reconcilePositions(adapter, db, memory, trackedPositions, ["pool1"]);

        expect(trackedPositions.get("pubkey1")?.tokenXSymbol).toBe("STONK");
        expect(trackedPositions.get("pubkey1")?.tokenYSymbol).toBe("USDC");
        expect((yield* db.getPosition("pubkey1"))?.tokenXSymbol).toBe("STONK");
      }),
      dbLayer,
    );
  });
});
