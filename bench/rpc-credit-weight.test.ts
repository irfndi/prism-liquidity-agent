/**
 * Observation-only RPC credit-weight accounting (#609).
 *
 * Catches, in order:
 *  - a weight table that charges standard Solana methods (or unknown methods)
 *    anything other than 1 credit;
 *  - `getProgramAccounts` and `getProgramAccountsV2` sharing one weight (the
 *    Helius wallet crawl moved from 10 credits/call to 1 credit/page);
 *  - a Helius DAS method falling through to the 1-credit default;
 *  - batch accounting charging only the physical HTTP request instead of every
 *    logical batch item (or losing malformed/methodless items' containment);
 *  - non-RPC HTTP, cache hits or loopback calls leaking into `wireCredits`;
 *  - the `Scan cycle complete` telemetry line dropping `wireCredits`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logCycleComplete } from "../engine/cycle/cycle-rpc-telemetry.js";
import { rpcCreditWeight } from "../engine/rpc-credit-weight.js";
import type { AgentCycle } from "../engine/types.js";
import {
  meteredFetchWithSignal,
  recordWireCacheHit,
  settleWireMeterResponses,
  setWireMeterEnabled,
  snapshotAndResetWireBytes,
} from "../engine/wire-meter.js";

const meteredFetch = meteredFetchWithSignal(new AbortController().signal);

const RPC_RESP = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } });

const STANDARD_METHODS = [
  "getAccountInfo",
  "getMultipleAccounts",
  "getSlot",
  "getLatestBlockhash",
  "getBlockHeight",
  "getBalance",
  "getSignatureStatuses",
  "getSignaturesForAddress",
  "getTransaction",
  "getTokenAccountsByOwner",
  "sendTransaction",
  "simulateTransaction",
] as const;

const DAS_METHODS = [
  "getAsset",
  "getAssetBatch",
  "getAssetsByOwner",
  "getAssetsByGroup",
  "getAssetsByCreator",
  "getAssetsByAuthority",
  "searchAssets",
  "getAssetProof",
  "getAssetProofBatch",
  "getTokenAccounts",
] as const;

function stubFetch(responseBody = RPC_RESP): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(responseBody, { status: 200 })),
  );
}

function rpcBody(method: string, id: number | string = 1, params: unknown[] = []): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

beforeEach(() => {
  setWireMeterEnabled(true);
  snapshotAndResetWireBytes();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setWireMeterEnabled(true);
  snapshotAndResetWireBytes();
});

describe("RPC credit weight table", () => {
  it("charges standard Solana JSON-RPC methods 1 credit", () => {
    for (const method of STANDARD_METHODS) {
      expect(rpcCreditWeight(method), method).toBe(1);
    }
  });

  it("charges legacy getProgramAccounts 10 credits and getProgramAccountsV2 1 credit/page", () => {
    expect(rpcCreditWeight("getProgramAccounts")).toBe(10);
    expect(rpcCreditWeight("getProgramAccountsV2")).toBe(1);
  });

  it("charges every Helius DAS method 10 credits", () => {
    for (const method of DAS_METHODS) {
      expect(rpcCreditWeight(method), method).toBe(10);
    }
  });

  it("falls back to 1 credit for unknown methods and trims method names", () => {
    expect(rpcCreditWeight("getSomethingCustom")).toBe(1);
    expect(rpcCreditWeight("getAccountInfo ")).toBe(1);
    expect(rpcCreditWeight("  getProgramAccounts  ")).toBe(10);
    expect(rpcCreditWeight(" getAsset ")).toBe(10);
  });
});

describe("wire meter credit accounting", () => {
  it("sums per-method credits into byRpcMethod, byHost and wireCredits; non-RPC and caches add 0", async () => {
    stubFetch();
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: rpcBody("getAccountInfo"),
    });
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: rpcBody("getProgramAccounts"),
    });
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: rpcBody("getProgramAccountsV2"),
    });
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: rpcBody("getAsset"),
    });
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: rpcBody("getSomethingCustom"),
    });
    await meteredFetch("https://api.jup.ag/price/v3?ids=SOL");
    recordWireCacheHit("rpc.example.com", "getAccountInfo");
    await settleWireMeterResponses();

    const snap = snapshotAndResetWireBytes();
    expect(snap.byRpcMethod["rpc.example.com|getAccountInfo"]).toMatchObject({
      calls: 1,
      credits: 1,
      cacheHits: 1,
    });
    expect(snap.byRpcMethod["rpc.example.com|getProgramAccounts"]?.credits).toBe(10);
    expect(snap.byRpcMethod["rpc.example.com|getProgramAccountsV2"]?.credits).toBe(1);
    expect(snap.byRpcMethod["rpc.example.com|getAsset"]?.credits).toBe(10);
    expect(snap.byRpcMethod["rpc.example.com|getSomethingCustom"]?.credits).toBe(1);
    expect(snap.byHost["rpc.example.com"]?.credits).toBe(1 + 10 + 1 + 10 + 1);
    expect(snap.byHost["api.jup.ag"]?.credits).toBe(0);
    expect(snap.wireCredits).toBe(23);
  });

  it("sums batch credits over every logical item while counting one physical HTTP request", async () => {
    const batchBody = JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [] },
      { jsonrpc: "2.0", id: 2, method: "getAccountInfo", params: [] },
      { jsonrpc: "2.0", id: 3, method: "getProgramAccounts", params: [] },
      { jsonrpc: "2.0", id: 4, method: "getAsset", params: [] },
      { jsonrpc: "2.0", id: 5, method: "getProgramAccountsV2", params: [] },
      { jsonrpc: "2.0", id: 6, params: [] },
    ]);
    stubFetch(JSON.stringify([]));
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: batchBody });
    await settleWireMeterResponses();

    const snap = snapshotAndResetWireBytes();
    expect(snap.byKey["rpc.example.com|POST|rpc:batch(len=6)"]?.count).toBe(1);
    expect(snap.totals.count).toBe(1);
    expect(snap.byHost["rpc.example.com"]).toMatchObject({
      calls: 1,
      credits: 1 + 1 + 10 + 10 + 1,
    });
    expect(snap.byRpcMethod["rpc.example.com|getAccountInfo"]).toMatchObject({
      calls: 2,
      credits: 2,
    });
    expect(snap.byRpcMethod["rpc.example.com|getProgramAccounts"]?.credits).toBe(10);
    expect(snap.byRpcMethod["rpc.example.com|getAsset"]?.credits).toBe(10);
    expect(snap.byRpcMethod["rpc.example.com|getProgramAccountsV2"]?.credits).toBe(1);
    expect(snap.wireCredits).toBe(23);
    // The malformed methodless item contributes neither a method bucket nor credits.
    expect(Object.keys(snap.byRpcMethod)).toHaveLength(4);
    expect(snap.byRpcMethod["rpc.example.com|getProgramAccounts"]).toMatchObject({
      credits: 10,
    });
  });

  it("distinguishes getProgramAccounts (10) from paginated getProgramAccountsV2 pages (1 each)", async () => {
    stubFetch();
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: rpcBody("getProgramAccounts"),
    });
    await settleWireMeterResponses();
    expect(snapshotAndResetWireBytes().wireCredits).toBe(10);

    for (let page = 0; page < 3; page += 1) {
      await meteredFetch("https://rpc.example.com/", {
        method: "POST",
        body: rpcBody("getProgramAccountsV2", page),
      });
    }
    await settleWireMeterResponses();
    const paged = snapshotAndResetWireBytes();
    expect(paged.byRpcMethod["rpc.example.com|getProgramAccountsV2"]).toMatchObject({
      calls: 3,
      credits: 3,
    });
    expect(paged.wireCredits).toBe(3);
  });

  it("sums credits over visible items in an oversized batch prefix", async () => {
    const largeBatch = JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "getAsset", params: ["x".repeat(40_000)] },
      { jsonrpc: "2.0", id: 2, method: "getProgramAccounts", params: ["y".repeat(40_000)] },
    ]);
    stubFetch(RPC_RESP);
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: largeBatch,
    });
    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.byKey["rpc.example.com|POST|rpc:batch(len>=2)"]?.count).toBe(1);
    expect(snap.byRpcMethod["rpc.example.com|getAsset"]?.credits).toBe(10);
    expect(snap.byRpcMethod["rpc.example.com|getProgramAccounts"]?.credits).toBe(10);
    expect(snap.wireCredits).toBe(20);
  });

  it("excludes loopback RPC credits from wireCredits", async () => {
    stubFetch();
    await meteredFetch("http://127.0.0.1:8899/", {
      method: "POST",
      body: rpcBody("getProgramAccounts"),
    });
    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.local.count).toBe(1);
    expect(snap.byRpcMethod).toEqual({});
    expect(snap.wireCredits).toBe(0);
  });

  it("surfaces wireCredits alongside wireBytes and wireRequests on Scan cycle complete", async () => {
    stubFetch();
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: rpcBody("getProgramAccounts"),
    });
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: rpcBody("getAsset"),
    });
    await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: rpcBody("getAccountInfo"),
    });
    await settleWireMeterResponses();
    const snapshot = snapshotAndResetWireBytes();
    expect(snapshot.wireCredits).toBe(21);

    const lines: Array<ReadonlyArray<unknown>> = [];
    vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      lines.push(args);
    });
    const cycle: AgentCycle = {
      cycleId: "cycle-credit-test",
      startedAt: Date.now() - 1_000,
      poolsScanned: 1,
      poolsDecided: 1,
      poolsExecuted: 0,
      poolsFailed: 0,
      decisions: [],
      totalGasCostSol: 0,
      paperTrading: true,
      rollingRealizedPnlHalted: false,
    };
    logCycleComplete(
      {
        sessionEntriesExecuted: 0,
        sessionExitsExecuted: 0,
        trackedPositions: new Map(),
        dailyDrawdownPctSol: null,
        effectiveSolPriceForEquity: () => null,
        dailyBaselineEquitySol: null,
      },
      cycle,
      snapshot,
      Date.now(),
    );

    const complete = lines.find((args) => {
      const first = args[0];
      return (
        Object.prototype.toString.call(first) === "[object String]" &&
        String(first).endsWith("Scan cycle complete")
      );
    });
    expect(complete, "expected a Scan cycle complete log").toBeDefined();
    // SAFETY: logCycleComplete logs its flat telemetry object as the second console arg.
    const payload = complete?.[1] as
      | {
          readonly wireBytes?: number;
          readonly wireRequests?: number;
          readonly wireCredits?: number;
        }
      | undefined;
    expect(payload?.wireCredits).toBe(21);
    expect(payload?.wireRequests).toBe(3);
    expect(payload?.wireBytes).toBe(snapshot.totals.totalBytes);
    // Snapshot emission resets the credit window alongside the byte counters.
    expect(snapshotAndResetWireBytes().wireCredits).toBe(0);
  });
});
