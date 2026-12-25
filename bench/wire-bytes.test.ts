/**
 * Wire-byte meter (BR0/BR18): deterministic byte accounting over stubbed
 * fetch. Fixture bodies are frozen strings — totals are asserted exactly so
 * wire reductions in later BR PRs are provable against this golden.
 */
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { Connection } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES,
  installWireMeter,
  meteredFetchWithSignal,
  pendingResponseMeasurementCount,
  recordWebSocketBytes,
  recordWireCacheHit,
  settleWireMeterResponses,
  setWireMeterEnabled,
  setWireMeterRawCaptureEnabled,
  snapshotAndResetWireBytes,
  type WireBytesSnapshot,
  type WireHostStats,
} from "../engine/wire-meter.js";

const meteredFetch = meteredFetchWithSignal(new AbortController().signal);

const RPC_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "getAccountInfo",
  params: ["5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", { encoding: "base64" }],
});
const RPC_RESP = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } });
const encoder = new TextEncoder();

let uninstall: (() => void) | null = null;

beforeEach(() => {
  setWireMeterEnabled(true);
  setWireMeterRawCaptureEnabled(false);
  snapshotAndResetWireBytes();
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  setWireMeterEnabled(true);
  setWireMeterRawCaptureEnabled(false);
  snapshotAndResetWireBytes();
});

function stubFetch(responseBody: string, headers?: Record<string, string>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      headers === undefined
        ? new Response(responseBody, { status: 200 })
        : new Response(responseBody, { status: 200, headers }),
    ),
  );
}

function emptyHostStats(): WireHostStats {
  return {
    count: 0,
    requestBodyBytes: 0,
    requestWireBytes: 0,
    responseWireBytes: 0,
    decodedResponseBytes: 0,
    cacheHits: 0,
    wsSentBytes: 0,
    wsReceivedBytes: 0,
    reqBytes: 0,
    respBytes: 0,
    decodedBytes: 0,
    wireBytes: 0,
    totalBytes: 0,
  };
}

function headersByteLength(headers: Record<string, string>): number {
  return Object.entries(headers).reduce(
    (sum, [name, value]) =>
      sum + encoder.encode(name).byteLength + encoder.encode(value).byteLength + 4,
    0,
  );
}

describe("wire meter pending-response cap", () => {
  it("reserves a slot before cloning, so the 257th body is never pulled", async () => {
    const pulls = new Map<number, number>();
    let requestIndex = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const index = requestIndex++;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(1));
          },
          pull() {
            pulls.set(index, (pulls.get(index) ?? 0) + 1);
            // Never completes: every accepted measurement stays pending.
            return new Promise<void>(() => undefined);
          },
        });
        return new Response(stream, { status: 200 });
      }),
    );

    for (let index = 0; index < 257; index += 1) {
      await meteredFetch(`https://rpc.example.com/${index}`);
    }

    // The first 256 responses were cloned + drained; the 257th was skipped
    // BEFORE creating a clone, so its body was never pulled.
    expect(pulls.get(0) ?? 0).toBeGreaterThan(0);
    expect(pulls.get(256) ?? 0).toBe(0);

    // Settlement aborts the outstanding clone drains, releasing reservations
    // instead of merely dropping the promises from the pending set.
    await settleWireMeterResponses(5);
    expect(pulls.size).toBe(256);
  });

  it("stops an oversized drain without awaiting a pending clone cancel", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled <= 9) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        // The tee's clone cancel stays pending until the caller consumes or
        // cancels the original response — mirroring a large unread body.
        return new Promise<void>(() => undefined);
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 200 })),
    );

    await meteredFetch("https://api.example.com/oversized");
    const deadline = Date.now() + 5_000;
    while (pendingResponseMeasurementCount() > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // The 8 MiB cap releases the reservation immediately instead of awaiting a
    // clone cancel that cannot settle until the caller reads its own branch.
    expect(pendingResponseMeasurementCount()).toBe(0);
    const stats = snapshotAndResetWireBytes().byKey["api.example.com|GET|/oversized"];
    expect(stats?.decodedResponseBytes).toBe(8 * 1024 * 1024);
  });
});

describe("wire meter", () => {
  it("counts JSON-RPC request/response bytes under the rpc method key", async () => {
    stubFetch(RPC_RESP);
    await meteredFetch("https://rpc.example.com/?api-key=SECRETKEY123", {
      method: "POST",
      body: RPC_BODY,
      headers: { "content-type": "application/json" },
    });

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    const key = "rpc.example.com|POST|rpc:getAccountInfo";
    expect(Object.keys(snap.byKey)).toEqual([key]);
    // API key in the URL query must never appear in any key.
    expect(key).not.toContain("SECRETKEY123");
    expect(snap.byKey[key]?.count).toBe(1);
    expect(snap.byKey[key]?.respBytes).toBe(encoder.encode(RPC_RESP).byteLength);
    expect(snap.byKey[key]?.requestBodyBytes).toBe(encoder.encode(RPC_BODY).byteLength);
    expect(snap.byKey[key]?.reqBytes).toBeGreaterThan(encoder.encode(RPC_BODY).byteLength);
    expect(snap.totals.count).toBe(1);
    expect(snap.totals.totalBytes).toBe(snap.byKey[key]?.totalBytes ?? 0);
  });

  it("templates long REST path segments to :id", async () => {
    stubFetch("{}");
    await meteredFetch(
      "https://dlmm.datapi.meteora.ag/pools/5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
    );
    await meteredFetch("https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000");

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.byKey["dlmm.datapi.meteora.ag|GET|/pools/:id"]?.count).toBe(1);
    expect(snap.byKey["dlmm.datapi.meteora.ag|GET|/pools"]?.count).toBe(1);
  });

  it("buckets loopback under local and excludes it from totals", async () => {
    stubFetch("{}");
    await meteredFetch("http://127.0.0.1:18793/signals");
    await meteredFetch("http://127.0.0.42:18793/signals");
    await meteredFetch("http://127.255.255.255:18793/signals");
    await meteredFetch("https://api.example.com/pools");

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.local.count).toBe(3);
    expect(snap.totals.count).toBe(1);
    expect(Object.keys(snap.byKey)).toEqual(["api.example.com|GET|/pools"]);
    expect(Object.keys(snap.byHost)).toEqual(["api.example.com"]);
    expect(snap.local.wireBytes).toBeGreaterThan(0);
  });

  it("snapshotAndReset zeroes the counters", async () => {
    stubFetch("{}");
    await meteredFetch("https://api.example.com/pools");
    await settleWireMeterResponses();
    const first = snapshotAndResetWireBytes();
    expect(first.totals.count).toBe(1);
    const second = snapshotAndResetWireBytes();
    expect(second.totals).toEqual(emptyHostStats());
    expect(second.byKey).toEqual({});
    expect(second.byHost).toEqual({});
    expect(second.byRpcMethod).toEqual({});
  });

  it("counts exposed response bytes instead of trusting content-length", async () => {
    stubFetch("x", { "content-length": "2000000" });
    const res = await meteredFetch("https://api.example.com/releases/latest");
    // Caller still receives the real (stub) body untouched.
    expect(await res.text()).toBe("x");

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    const stats = snap.byKey["api.example.com|GET|/releases/latest"];
    expect(stats?.respBytes).toBe(1);
    expect(stats?.decodedResponseBytes).toBe(1);
    // Identity transfer: wire bytes follow the decoded length, not the lie.
    expect(stats?.responseWireBytes).toBe(1);
  });

  it("installed global wrapper counts and uninstall restores fetch identity", async () => {
    stubFetch(RPC_RESP);
    const stubbed = globalThis.fetch;
    uninstall = installWireMeter();
    expect(globalThis.fetch).not.toBe(stubbed);

    await globalThis.fetch("https://rpc.example.com/", { method: "POST", body: RPC_BODY });
    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.totals.count).toBe(1);

    uninstall();
    uninstall = null;
    expect(globalThis.fetch).toBe(stubbed);
  });

  it("disabled meter passes through without counting", async () => {
    stubFetch(RPC_RESP);
    setWireMeterEnabled(false);
    const res = await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: RPC_BODY,
    });
    expect(res.status).toBe(200);
    expect(snapshotAndResetWireBytes().totals.count).toBe(0);
  });

  it("golden: one simulated cycle totals are byte-exact", async () => {
    stubFetch(RPC_RESP);
    // 2 RPC calls + 1 REST call, frozen fixtures.
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: RPC_BODY });
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: RPC_BODY });
    await meteredFetch("https://dlmm.datapi.meteora.ag/pools?page=1");

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.totals.count).toBe(3);
    expect(snap.wireCredits).toBe(2);
    expect(snap.byKey["rpc.example.com|POST|rpc:getAccountInfo"]?.count).toBe(2);
    expect(snap.byKey["rpc.example.com|POST|rpc:getAccountInfo"]?.respBytes).toBe(
      encoder.encode(RPC_RESP).byteLength * 2,
    );
    expect(snap.byKey["dlmm.datapi.meteora.ag|GET|/pools"]?.count).toBe(1);
    const rpcRequestBody = encoder.encode(RPC_BODY).byteLength;
    const rpcRequestWire =
      rpcRequestBody +
      encoder.encode("https://rpc.example.com/").byteLength +
      encoder.encode("POST").byteLength +
      DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES;
    const restRequestWire =
      encoder.encode("https://dlmm.datapi.meteora.ag/pools?page=1").byteLength +
      encoder.encode("GET").byteLength +
      DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES;
    const responseBytes = encoder.encode(RPC_RESP).byteLength;
    const totalWire = rpcRequestWire * 2 + restRequestWire + responseBytes * 3;
    expect(snap.totals).toEqual({
      ...emptyHostStats(),
      count: 3,
      requestBodyBytes: rpcRequestBody * 2,
      requestWireBytes: rpcRequestWire * 2 + restRequestWire,
      responseWireBytes: responseBytes * 3,
      decodedResponseBytes: responseBytes * 3,
      reqBytes: rpcRequestWire * 2 + restRequestWire,
      respBytes: responseBytes * 3,
      decodedBytes: responseBytes * 3,
      wireBytes: totalWire,
      totalBytes: totalWire,
    });
    expect(snap.byKey["rpc.example.com|POST|rpc:getAccountInfo"]).toEqual({
      ...emptyHostStats(),
      count: 2,
      requestBodyBytes: rpcRequestBody * 2,
      requestWireBytes: rpcRequestWire * 2,
      responseWireBytes: responseBytes * 2,
      decodedResponseBytes: responseBytes * 2,
      reqBytes: rpcRequestWire * 2,
      respBytes: responseBytes * 2,
      decodedBytes: responseBytes * 2,
      wireBytes: (rpcRequestWire + responseBytes) * 2,
      totalBytes: (rpcRequestWire + responseBytes) * 2,
    });
    expect(snap.byKey["dlmm.datapi.meteora.ag|GET|/pools"]).toEqual({
      ...emptyHostStats(),
      count: 1,
      requestWireBytes: restRequestWire,
      responseWireBytes: responseBytes,
      decodedResponseBytes: responseBytes,
      reqBytes: restRequestWire,
      respBytes: responseBytes,
      decodedBytes: responseBytes,
      wireBytes: restRequestWire + responseBytes,
      totalBytes: restRequestWire + responseBytes,
    });
  });

  it("separates requestBodyBytes from requestWireBytes with realistic overhead", async () => {
    stubFetch("{}");
    const headers = { "content-type": "application/json", "x-custom": "value" };
    const body = JSON.stringify({ hello: "world" });
    const url = "https://api.example.com/v1/items?x=1";
    await meteredFetch(url, { method: "POST", headers, body });

    await settleWireMeterResponses();
    const stats = snapshotAndResetWireBytes().byKey["api.example.com|POST|/v1/items"];
    const bodyBytes = encoder.encode(body).byteLength;
    expect(DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES).toBeGreaterThanOrEqual(180);
    expect(DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES).toBeLessThanOrEqual(200);
    expect(stats?.requestBodyBytes).toBe(bodyBytes);
    expect(stats?.requestWireBytes).toBe(
      bodyBytes +
        headersByteLength(headers) +
        encoder.encode(url).byteLength +
        encoder.encode("POST").byteLength +
        DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES,
    );
    expect(stats?.requestWireBytes).toBeGreaterThan(stats?.requestBodyBytes ?? 0);
  });

  it("returns before a delayed response stream finishes counting", async () => {
    let releaseStream: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        void gate.then(() => {
          controller.enqueue(new TextEncoder().encode("delayed"));
          controller.close();
        });
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body)),
    );

    const response = await meteredFetch("https://api.example.com/delayed");
    expect(response.status).toBe(200);
    releaseStream?.();
    expect(await response.text()).toBe("delayed");
    await settleWireMeterResponses();
    expect(snapshotAndResetWireBytes().byKey["api.example.com|GET|/delayed"]?.respBytes).toBe(7);
  });

  it("records failed attempts with request bytes and zero response bytes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );

    await expect(meteredFetch("https://api.example.com/failure")).rejects.toThrow("network down");
    const stats = snapshotAndResetWireBytes().byKey["api.example.com|GET|/failure"];
    expect(stats?.count).toBe(1);
    expect(stats?.reqBytes).toBeGreaterThan(0);
    expect(stats?.respBytes).toBe(0);
    expect(stats?.responseWireBytes).toBe(0);
  });

  it("uses init method and body overrides for Request inputs", async () => {
    stubFetch(RPC_RESP);
    const request = new Request("https://rpc.example.com/?api-key=SECRETKEY123");
    await meteredFetch(request, {
      method: "POST",
      body: RPC_BODY,
      headers: { "content-type": "application/json" },
    });

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.byKey["rpc.example.com|POST|rpc:getAccountInfo"]?.count).toBe(1);
  });

  it("extracts an RPC method from the bounded prefix of a large request", async () => {
    stubFetch(RPC_RESP);
    const largeBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTransaction",
      params: ["x".repeat(70_000)],
    });
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: largeBody });

    await settleWireMeterResponses();
    expect(
      snapshotAndResetWireBytes().byKey["rpc.example.com|POST|rpc:getTransaction"]?.count,
    ).toBe(1);
  });

  it("counts JSON-RPC batch items per method with physical bytes counted once", async () => {
    const batchBody = JSON.stringify([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "getAccountInfo",
        params: ["11111111111111111111111111111111", { encoding: "base64" }],
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "getAccountInfo",
        params: ["22222222222222222222222222222222", { encoding: "base64" }],
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "getBalance",
        params: ["11111111111111111111111111111111"],
      },
    ]);
    const batchResp = JSON.stringify([
      { jsonrpc: "2.0", id: 1, result: { value: null } },
      { jsonrpc: "2.0", id: 2, result: { value: { lamports: 5 } } },
      { jsonrpc: "2.0", id: 3, result: { value: 42 } },
    ]);
    stubFetch(batchResp);
    const headers = { "content-type": "application/json" };
    const url = "https://RPC.EXAMPLE.COM/?api-key=SECRETKEY123";
    await meteredFetch(url, { method: "POST", body: batchBody, headers });

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    const key = "rpc.example.com|POST|rpc:batch(len=3)";
    const bodyBytes = encoder.encode(batchBody).byteLength;
    const respBytes = encoder.encode(batchResp).byteLength;
    const wireBytes =
      bodyBytes +
      headersByteLength(headers) +
      encoder.encode(url).byteLength +
      encoder.encode("POST").byteLength +
      DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES;
    // Physical bucket: one HTTP request, full bytes, normalized host.
    expect(Object.keys(snap.byKey)).toEqual([key]);
    expect(snap.byKey[key]).toMatchObject({
      count: 1,
      requestBodyBytes: bodyBytes,
      requestWireBytes: wireBytes,
      responseWireBytes: respBytes,
      decodedResponseBytes: respBytes,
    });
    // Physical totals/byHost count the one HTTP request (batching wins stay
    // provable as HTTP reductions); bytes are not doubled per item.
    expect(snap.totals).toMatchObject({
      count: 1,
      requestBodyBytes: bodyBytes,
      requestWireBytes: wireBytes,
      responseWireBytes: respBytes,
      decodedResponseBytes: respBytes,
    });
    expect(snap.byHost["rpc.example.com"]).toMatchObject({
      calls: 1,
      requestBodyBytes: bodyBytes,
      decodedResponseBytes: respBytes,
    });
    const accountInfo = snap.byRpcMethod["rpc.example.com|getAccountInfo"]!;
    const balance = snap.byRpcMethod["rpc.example.com|getBalance"]!;
    expect(accountInfo.calls).toBe(2);
    expect(balance.calls).toBe(1);
    // Logical per-item total = sum of byRpcMethod calls (3 batch items).
    expect(accountInfo.calls + balance.calls).toBe(3);
    expect(accountInfo.requestBodyBytes + balance.requestBodyBytes).toBe(bodyBytes);
    expect(accountInfo.decodedResponseBytes + balance.decodedResponseBytes).toBe(respBytes);
    expect(accountInfo.responseWireBytes + balance.responseWireBytes).toBe(respBytes);
    // Attribution follows per-item serialized size: each getAccountInfo item
    // (address + config params) outweighs the bare getBalance item.
    expect(accountInfo.requestBodyBytes / 2).toBeGreaterThan(balance.requestBodyBytes);
    expect(JSON.stringify(snap)).not.toContain("SECRETKEY123");
  });

  it("counts malformed batch items in len/totals but no method bucket, and empty batches in byKey", async () => {
    const batchBody = JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "getBalance", params: ["11111111111111111111111111111111"] },
      { jsonrpc: "2.0", id: 2, params: [] },
    ]);
    const batchResp = JSON.stringify([
      { jsonrpc: "2.0", id: 1, result: { value: 1 } },
      { jsonrpc: "2.0", id: 2, error: { code: -32600, message: "missing method" } },
    ]);
    stubFetch(batchResp);
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: batchBody });

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    const key = "rpc.example.com|POST|rpc:batch(len=2)";
    expect(snap.byKey[key]?.count).toBe(1);
    expect(snap.totals.count).toBe(1);
    expect(Object.keys(snap.byRpcMethod)).toEqual(["rpc.example.com|getBalance"]);
    expect(snap.byRpcMethod["rpc.example.com|getBalance"]?.calls).toBe(1);
    // The malformed item's apportioned share is dropped, never reassigned.
    expect(snap.byRpcMethod["rpc.example.com|getBalance"]?.decodedResponseBytes).toBeLessThan(
      encoder.encode(batchResp).byteLength,
    );
    expect(snap.byKey[key]?.decodedResponseBytes).toBe(encoder.encode(batchResp).byteLength);

    stubFetch("[]");
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: "[]" });
    await settleWireMeterResponses();
    const emptySnap = snapshotAndResetWireBytes();
    expect(emptySnap.byKey["rpc.example.com|POST|rpc:batch(len=0)"]?.count).toBe(1);
    expect(emptySnap.byKey["rpc.example.com|POST|rpc:batch(len=0)"]?.requestBodyBytes).toBe(2);
    expect(emptySnap.totals.count).toBe(1);
    expect(emptySnap.byRpcMethod).toEqual({});
  });

  it("keeps plain (non-RPC) array bodies on path keying", async () => {
    stubFetch("{}");
    await meteredFetch("https://api.example.com/items", {
      method: "POST",
      body: JSON.stringify([1, 2, 3]),
    });

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(Object.keys(snap.byKey)).toEqual(["api.example.com|POST|/items"]);
    expect(snap.totals.count).toBe(1);
    expect(snap.byRpcMethod).toEqual({});
  });

  it("extracts batch methods from the bounded prefix of an oversized batch", async () => {
    stubFetch(RPC_RESP);
    const largeBody = JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "getTransaction", params: ["x".repeat(40_000)] },
      { jsonrpc: "2.0", id: 2, method: "getTransaction", params: ["y".repeat(40_000)] },
    ]);
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: largeBody });

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.byKey["rpc.example.com|POST|rpc:batch(len>=2)"]?.count).toBe(1);
    expect(snap.totals.count).toBe(1);
    expect(snap.byRpcMethod["rpc.example.com|getTransaction"]?.calls).toBe(2);
    expect(snap.byRpcMethod["rpc.example.com|getTransaction"]?.requestBodyBytes).toBe(
      encoder.encode(largeBody).byteLength,
    );
  });

  it("meters web3 _rpcBatchRequest through the injected Connection fetch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const probe = new Request("http://wire-meter.invalid/", {
          method: "POST",
          body: init?.body ?? null,
        });
        const bodyText = (await probe.text()) || "[]";
        // SAFETY: this stub only echoes each request's id back; web3 sends a
        // JSON array of request objects, verified by the length assertion below.
        const requests = JSON.parse(bodyText) as ReadonlyArray<{ readonly id?: string | number }>;
        const response = requests.map((request, index) => ({
          jsonrpc: "2.0",
          id: request.id ?? index,
          result: {
            value: {
              data: ["AA==", "base64"],
              lamports: 1,
              owner: "11111111111111111111111111111111",
              executable: false,
              rentEpoch: 0,
            },
          },
        }));
        return new Response(JSON.stringify(response), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const conn = new Connection("https://rpc.example.com/?api-key=SECRETKEY123", {
      commitment: "confirmed",
      fetch: meteredFetch,
    });
    interface BatchResponseItem {
      readonly id?: string | number;
    }
    interface RpcBatchConnection {
      readonly _rpcBatchRequest?: (
        requests: ReadonlyArray<{
          readonly methodName: string;
          readonly args: ReadonlyArray<unknown>;
        }>,
      ) => Promise<ReadonlyArray<BatchResponseItem>>;
    }
    // SAFETY: web3 1.99 Connection exposes `_rpcBatchRequest` at runtime (the
    // same internal hook engine/adapter/live/bin-slices.ts calls); the
    // toBeDefined assertion below fails loudly on builds without it.
    const batchConn = conn as Connection & RpcBatchConnection;
    expect(batchConn._rpcBatchRequest).toBeDefined();
    const raw = await batchConn._rpcBatchRequest!([
      {
        methodName: "getAccountInfo",
        args: ["11111111111111111111111111111111", { encoding: "base64" }],
      },
      {
        methodName: "getAccountInfo",
        args: ["22222222222222222222222222222222", { encoding: "base64" }],
      },
    ]);
    expect(Array.isArray(raw)).toBe(true);
    expect(raw.length).toBe(2);

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.byKey["rpc.example.com|POST|rpc:batch(len=2)"]?.count).toBe(1);
    expect(snap.byRpcMethod["rpc.example.com|getAccountInfo"]?.calls).toBe(2);
    expect(snap.totals.count).toBe(1);
    expect(JSON.stringify(snap)).not.toContain("SECRETKEY123");
  });

  it("attributes raw-capture batch response bytes per method", async () => {
    const batchBody = JSON.stringify([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "getAccountInfo",
        params: ["11111111111111111111111111111111"],
      },
      { jsonrpc: "2.0", id: 2, method: "getBalance", params: ["11111111111111111111111111111111"] },
    ]);
    const batchResp = JSON.stringify([
      { jsonrpc: "2.0", id: 1, result: { value: { data: "x".repeat(400) } } },
      { jsonrpc: "2.0", id: 2, result: { value: 7 } },
    ]);
    const raw = new Uint8Array(gzipSync(encoder.encode(batchResp)));
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(raw, {
            status: 200,
            headers: { "content-encoding": "gzip", "content-length": String(raw.byteLength) },
          }),
      ),
    );
    setWireMeterRawCaptureEnabled(true);
    const response = await meteredFetch("https://rpc.example.com/", {
      method: "POST",
      body: batchBody,
    });
    expect(await response.text()).toBe(batchResp);

    const snap = snapshotAndResetWireBytes();
    const key = "rpc.example.com|POST|rpc:batch(len=2)";
    expect(snap.byKey[key]?.responseWireBytes).toBe(raw.byteLength);
    expect(snap.byKey[key]?.decodedResponseBytes).toBe(encoder.encode(batchResp).byteLength);
    const accountInfo = snap.byRpcMethod["rpc.example.com|getAccountInfo"]!;
    const balance = snap.byRpcMethod["rpc.example.com|getBalance"]!;
    expect(accountInfo.calls).toBe(1);
    expect(balance.calls).toBe(1);
    expect(accountInfo.responseWireBytes + balance.responseWireBytes).toBe(raw.byteLength);
    expect(accountInfo.decodedResponseBytes + balance.decodedResponseBytes).toBe(
      encoder.encode(batchResp).byteLength,
    );
  });

  it("counts the decoded body and ignores content-length for compressed responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("expanded", {
            headers: { "content-encoding": "gzip", "content-length": "4" },
          }),
      ),
    );
    await meteredFetch("https://api.example.com/compressed");
    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    const stats = snap.byKey["api.example.com|GET|/compressed"];
    expect(stats?.respBytes).toBe(8);
    expect(stats?.decodedResponseBytes).toBe(8);
    // Encoded size is known from content-length on a compressed response.
    expect(stats?.responseWireBytes).toBe(4);
    expect(stats?.wireBytes).toBe((stats?.requestWireBytes ?? 0) + 4);
    expect(snap.totals.decodedBytes).toBe(8);
    expect(snap.totals.responseWireBytes).toBe(4);
  });

  it("falls back to decoded bytes for compressed responses without content-length", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("decoded-body", { headers: { "content-encoding": "br" } })),
    );
    await meteredFetch("https://api.example.com/compressed-unknown");
    await settleWireMeterResponses();
    const stats = snapshotAndResetWireBytes().byKey["api.example.com|GET|/compressed-unknown"];
    expect(stats?.decodedResponseBytes).toBe(12);
    expect(stats?.responseWireBytes).toBe(12);
  });

  it("counts HEAD responses as bodyless even with a large content-length", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { headers: { "content-length": "2000000" } })),
    );
    await meteredFetch("https://api.example.com/head", { method: "HEAD" });
    await settleWireMeterResponses();
    const stats = snapshotAndResetWireBytes().byKey["api.example.com|HEAD|/head"];
    expect(stats?.respBytes).toBe(0);
    expect(stats?.responseWireBytes).toBe(0);
  });

  it("tracks per-host and per-RPC-method breakdowns with cache hits", async () => {
    stubFetch(RPC_RESP);
    const getBalanceBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "getBalance",
      params: ["5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6"],
    });
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: RPC_BODY });
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: getBalanceBody });
    await meteredFetch("https://api.jup.ag/price/v3?ids=SOL");
    recordWireCacheHit("rpc.example.com", "getAccountInfo");
    recordWireCacheHit("api.jup.ag");

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    const responseBytes = encoder.encode(RPC_RESP).byteLength;
    expect(Object.keys(snap.byHost)).toEqual(["api.jup.ag", "rpc.example.com"]);
    expect(Object.keys(snap.byRpcMethod)).toEqual([
      "rpc.example.com|getAccountInfo",
      "rpc.example.com|getBalance",
    ]);
    expect(snap.byHost["rpc.example.com"]).toMatchObject({
      host: "rpc.example.com",
      rpcMethod: null,
      calls: 2,
      cacheHits: 1,
      decodedResponseBytes: responseBytes * 2,
      responseWireBytes: responseBytes * 2,
    });
    expect(snap.byHost["api.jup.ag"]).toMatchObject({
      host: "api.jup.ag",
      rpcMethod: null,
      calls: 1,
      cacheHits: 1,
      decodedResponseBytes: responseBytes,
      responseWireBytes: responseBytes,
    });
    expect(snap.byRpcMethod["rpc.example.com|getAccountInfo"]).toMatchObject({
      host: "rpc.example.com",
      rpcMethod: "getAccountInfo",
      calls: 1,
      cacheHits: 1,
      requestBodyBytes: encoder.encode(RPC_BODY).byteLength,
      decodedResponseBytes: responseBytes,
      responseWireBytes: responseBytes,
    });
    expect(snap.byRpcMethod["rpc.example.com|getBalance"]).toMatchObject({
      host: "rpc.example.com",
      rpcMethod: "getBalance",
      calls: 1,
      cacheHits: 0,
      requestBodyBytes: encoder.encode(getBalanceBody).byteLength,
      decodedResponseBytes: responseBytes,
      responseWireBytes: responseBytes,
    });
    expect(snap.byRpcMethod["rpc.example.com|getAccountInfo"]?.requestWireBytes).toBe(
      snap.byKey["rpc.example.com|POST|rpc:getAccountInfo"]?.requestWireBytes,
    );
    expect(snap.totals.cacheHits).toBe(2);
  });

  it("raw capture measures true compressed wire bytes with zero caller-visible change", async () => {
    const original = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { value: { data: "abcdef0123456789".repeat(120) } },
    });
    const originalBytes = encoder.encode(original);
    const encoders = {
      gzip: (bytes: Uint8Array) => gzipSync(bytes),
      br: (bytes: Uint8Array) => brotliCompressSync(bytes),
      deflate: (bytes: Uint8Array) => deflateSync(bytes),
      zstd: (bytes: Uint8Array) => zstdCompressSync(bytes),
    };
    for (const [encoding, compress] of Object.entries(encoders)) {
      const raw = new Uint8Array(compress(originalBytes));
      let seenDecompress: boolean | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const initWithOption: RequestInit & { decompress?: boolean } = init ?? {};
          seenDecompress = initWithOption.decompress;
          return new Response(raw, {
            status: 200,
            headers: {
              "content-encoding": encoding,
              "content-length": String(raw.byteLength),
              "x-preserved": "yes",
            },
          });
        }),
      );
      setWireMeterRawCaptureEnabled(true);
      const response = await meteredFetch(`https://api.example.com/raw-${encoding}`);
      expect(seenDecompress).toBe(false);
      expect(await response.text()).toBe(original);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-preserved")).toBe("yes");

      const snap = snapshotAndResetWireBytes();
      const stats = snap.byKey[`api.example.com|GET|/raw-${encoding}`];
      expect(stats?.decodedResponseBytes).toBe(originalBytes.byteLength);
      expect(stats?.responseWireBytes).toBe(raw.byteLength);
      expect(stats?.responseWireBytes).toBeLessThan(stats?.decodedResponseBytes ?? 0);
      expect(stats?.wireBytes).toBe((stats?.requestWireBytes ?? 0) + raw.byteLength);
      setWireMeterRawCaptureEnabled(false);
    }
  });

  it("keeps decoding an in-flight raw-capture response after raw mode is disabled", async () => {
    const original = JSON.stringify({ ok: true, payload: "x".repeat(600) });
    const originalBytes = encoder.encode(original);
    const raw = new Uint8Array(gzipSync(originalBytes));
    let fetchStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    let releaseFetch: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let seenDecompress: boolean | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const initWithOption: RequestInit & { decompress?: boolean } = init ?? {};
        seenDecompress = initWithOption.decompress;
        fetchStarted?.();
        await gate;
        return new Response(raw, {
          status: 200,
          headers: {
            "content-encoding": "gzip",
            "content-length": String(raw.byteLength),
          },
        });
      }),
    );
    setWireMeterRawCaptureEnabled(true);
    const pending = meteredFetch("https://api.example.com/raw-in-flight");
    await started;
    expect(seenDecompress).toBe(false);
    setWireMeterRawCaptureEnabled(false);
    releaseFetch?.();

    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(original);
    const stats = snapshotAndResetWireBytes().byKey["api.example.com|GET|/raw-in-flight"];
    expect(stats?.decodedResponseBytes).toBe(originalBytes.byteLength);
    expect(stats?.responseWireBytes).toBe(raw.byteLength);
  });

  it("returns a raw-captured streaming response before its delayed body finishes", async () => {
    const original = "streamed-raw-capture ".repeat(200);
    const originalBytes = encoder.encode(original);
    const raw = new Uint8Array(gzipSync(originalBytes));
    let releaseChunk: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        await gate;
        controller.enqueue(raw);
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(body, { status: 200, headers: { "content-encoding": "gzip" } }),
      ),
    );
    setWireMeterRawCaptureEnabled(true);
    const pending = meteredFetch("https://api.example.com/raw-streamed");
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const settledBeforeRelease = settled;
    releaseChunk?.();
    expect(settledBeforeRelease).toBe(true);

    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(original);
    const stats = snapshotAndResetWireBytes().byKey["api.example.com|GET|/raw-streamed"];
    expect(stats?.decodedResponseBytes).toBe(originalBytes.byteLength);
    expect(stats?.responseWireBytes).toBe(raw.byteLength);
  });

  it("meters WebSocket bytes alongside HTTP and excludes loopback", () => {
    recordWebSocketBytes("rpc.example.com", "sent", 120);
    recordWebSocketBytes("rpc.example.com", "received", 300);
    recordWebSocketBytes("rpc.example.com", "in", 50);
    recordWebSocketBytes("127.0.0.1", "out", 999);
    recordWebSocketBytes("rpc.example.com", "received", -5);
    recordWebSocketBytes("rpc.example.com", "received", Number.NaN);

    const snap = snapshotAndResetWireBytes();
    expect(snap.totals.count).toBe(0);
    expect(snap.totals.wsSentBytes).toBe(120);
    expect(snap.totals.wsReceivedBytes).toBe(350);
    expect(snap.totals.wireBytes).toBe(470);
    expect(snap.byHost["rpc.example.com"]).toMatchObject({
      host: "rpc.example.com",
      rpcMethod: null,
      calls: 0,
      wsSentBytes: 120,
      wsReceivedBytes: 350,
    });
    expect(snap.byKey["rpc.example.com|WS|ws"]).toMatchObject({
      count: 0,
      wsSentBytes: 120,
      wsReceivedBytes: 350,
      wireBytes: 470,
    });
    expect(snap.local.wsSentBytes).toBe(999);
    expect(snap.local.wireBytes).toBe(999);
  });

  it("keeps every snapshot number finite and non-negative", async () => {
    stubFetch(RPC_RESP);
    await meteredFetch("https://rpc.example.com/", { method: "POST", body: RPC_BODY });
    await settleWireMeterResponses();
    recordWireCacheHit("127.0.0.1", "getBalance");
    recordWebSocketBytes("localhost", "received", 12);
    const snap = snapshotAndResetWireBytes();
    assertFiniteNonNegative(snap);
  });
});

function assertFiniteNonNegative(snap: WireBytesSnapshot): void {
  const numbers = [
    ...hostStatNumbers(snap.totals),
    ...hostStatNumbers(snap.local),
    ...Object.values(snap.byKey).flatMap(hostStatNumbers),
    ...Object.values(snap.byHost).flatMap((row) => [
      row.calls,
      row.requestWireBytes,
      row.responseWireBytes,
      row.decodedResponseBytes,
      row.cacheHits,
      row.requestBodyBytes,
      row.wsSentBytes,
      row.wsReceivedBytes,
      row.credits,
    ]),
    ...Object.values(snap.byRpcMethod).flatMap((row) => [
      row.calls,
      row.requestWireBytes,
      row.responseWireBytes,
      row.decodedResponseBytes,
      row.cacheHits,
      row.credits,
    ]),
    snap.wireCredits,
  ];
  for (const value of numbers) {
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
}

function hostStatNumbers(stats: WireHostStats): number[] {
  return [
    stats.count,
    stats.requestBodyBytes,
    stats.requestWireBytes,
    stats.responseWireBytes,
    stats.decodedResponseBytes,
    stats.cacheHits,
    stats.wsSentBytes,
    stats.wsReceivedBytes,
    stats.reqBytes,
    stats.respBytes,
    stats.decodedBytes,
    stats.wireBytes,
    stats.totalBytes,
  ];
}
