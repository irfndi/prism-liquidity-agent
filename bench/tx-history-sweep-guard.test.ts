import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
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
    let callsWhileFirstInFlight = -1;
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, {
        cycles: 99,
        fallbackMs: 4_000,
        settleMs: 100,
        until: () => {
          completedCycles += 1;
          // Cycle 1 is the startup cycle; cycles 2 and 3 are scheduled
          // cycles. The first sweep is still hung during both scheduled
          // cycles, so the second trigger must be skipped.
          if (completedCycles === 3) {
            callsWhileFirstInFlight = rpcCalls;
            pendingRpc[0]?.(new Response(null, { status: 404 }));
          }
          return completedCycles >= 4 && rpcCalls >= 2;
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
});
