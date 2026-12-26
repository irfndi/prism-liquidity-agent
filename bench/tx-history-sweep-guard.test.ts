import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { TX_HISTORY_LAST_TS_KEY } from "../engine/tx-history-reconcile.js";
import { resetGeckoOhlcvCache } from "../engine/gecko-ohlcv-service.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import { asOwner, makeAdapter, makeTestLayer, runProgramCycle } from "./helpers.js";

const WALLET = "WalletGuard111111111111111111111111111111111";

describe("tx-history backfill in-flight guard", () => {
  beforeEach(() => {
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetGeckoOhlcvCache();
    setGeckoRequestIntervalMsForTest(2_100);
  });

  it("skips overlapping sweep triggers while a sweep is in-flight and re-enables after failure", async () => {
    let rpcCalls = 0;
    const pendingRpc: Array<(response: Response) => void> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      rpcCalls += 1;
      return new Promise<Response>((resolve) => {
        pendingRpc.push(resolve);
      });
    });

    const layer = makeTestLayer({
      adapter: makeAdapter(
        {},
        {
          hasWallet: () => true,
          getWalletAddress: () => WALLET,
          getWalletBalanceUsd: () => Effect.succeed(10_000),
        },
      ),
      configOverrides: {
        paperTrading: false,
        autoUpdate: false,
        solanaRpcUrl: "https://rpc.example",
        solanaRpcFallbackUrl: "",
        scanIntervalMs: 30,
        txHistoryReconcileEnabled: true,
        txHistoryIntervalMs: 1,
        txHistoryLookbackDays: 1,
        txHistoryMaxSigsPerSweep: 100,
        txHistoryRpcMinIntervalMs: 0,
        watchlistPools: [],
      },
    });

    let completedCycles = 0;
    let firstInFlightCycle = -1;
    let callsWhileFirstInFlight = -1;
    let released = false;
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, {
        cycles: 99,
        fallbackMs: 4_000,
        settleMs: 100,
        until: () => {
          completedCycles += 1;
          // Start counting only once the first sweep's hanging fetch is
          // actually in flight, so scheduler jitter cannot snapshot before it
          // starts. Then let two scheduled cycles run while it is hung; the
          // second trigger must be skipped during both.
          if (firstInFlightCycle < 0 && rpcCalls >= 1) firstInFlightCycle = completedCycles;
          if (!released && firstInFlightCycle >= 0 && completedCycles >= firstInFlightCycle + 2) {
            callsWhileFirstInFlight = rpcCalls;
            released = true;
            pendingRpc[0]?.(new Response(null, { status: 404 }));
          }
          return released && rpcCalls >= 2;
        },
      });
    });

    await Effect.runPromise(
      asOwner<Effect.Effect<void, Error, never>>(Effect.provide(test, layer)),
    );

    // No overlapping sweep was spawned while the first fetch hung (HTTP 404
    // is non-retryable, so one sweep = one getSignaturesForAddress call).
    expect(callsWhileFirstInFlight).toBe(1);
    // The failed sweep released the guard, so a later scheduled cycle started
    // a fresh sweep (second in-flight fetch).
    expect(rpcCalls).toBe(2);
  }, 15_000);

  it("hydrates lastTxHistorySweepAtMs from persisted tx_history_last_ts on startup", async () => {
    let rpcCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      rpcCalls += 1;
      return new Response(null, { status: 404 });
    });
    const persistedTs = Date.now() - 60_000;
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {},
        {
          hasWallet: () => true,
          getWalletAddress: () => WALLET,
          getWalletBalanceUsd: () => Effect.succeed(10_000),
        },
      ),
      configOverrides: {
        paperTrading: false,
        autoUpdate: false,
        solanaRpcUrl: "https://rpc.example",
        solanaRpcFallbackUrl: "",
        scanIntervalMs: 30,
        txHistoryReconcileEnabled: true,
        txHistoryIntervalMs: 3_600_000,
        txHistoryLookbackDays: 1,
        txHistoryMaxSigsPerSweep: 100,
        txHistoryRpcMinIntervalMs: 0,
        watchlistPools: [],
      },
      wrapDb: (base) => ({
        getMetadata: (key) =>
          key === TX_HISTORY_LAST_TS_KEY
            ? Effect.succeed(String(persistedTs))
            : base.getMetadata(key),
      }),
    });

    await Effect.runPromise(
      Effect.provide(
        asOwner<Effect.Effect<void, Error, never>>(
          runProgramCycle(program, { cycles: 3, fallbackMs: 4_000, settleMs: 50 }),
        ),
        layer,
      ),
    );

    // The persisted sweep ran 60s ago and the interval is 1h: neither the
    // startup cycle nor the two scheduled cycles launch a redundant sweep.
    expect(rpcCalls).toBe(0);
  }, 15_000);
});
