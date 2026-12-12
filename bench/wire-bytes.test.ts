/**
 * Wire-byte meter (BR0): deterministic byte accounting over stubbed fetch.
 * Fixture bodies are frozen strings — totals are asserted exactly so wire
 * reductions in later BR PRs are provable against this golden.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installWireMeter,
  meteredFetch,
  settleWireMeterResponses,
  setWireMeterEnabled,
  snapshotAndResetWireBytes,
} from "../engine/wire-meter.js";

const RPC_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "getAccountInfo",
  params: ["5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", { encoding: "base64" }],
});
const RPC_RESP = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: null } });

let uninstall: (() => void) | null = null;

beforeEach(() => {
  setWireMeterEnabled(true);
  snapshotAndResetWireBytes();
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  setWireMeterEnabled(true);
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
    expect(snap.byKey[key]?.respBytes).toBe(new TextEncoder().encode(RPC_RESP).byteLength);
    expect(snap.byKey[key]?.reqBytes).toBeGreaterThan(
      new TextEncoder().encode(RPC_BODY).byteLength,
    );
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
  });

  it("snapshotAndReset zeroes the counters", async () => {
    stubFetch("{}");
    await meteredFetch("https://api.example.com/pools");
    await settleWireMeterResponses();
    const first = snapshotAndResetWireBytes();
    expect(first.totals.count).toBe(1);
    const second = snapshotAndResetWireBytes();
    expect(second.totals).toEqual({ count: 0, reqBytes: 0, respBytes: 0, totalBytes: 0 });
    expect(second.byKey).toEqual({});
  });

  it("counts exposed response bytes instead of trusting content-length", async () => {
    stubFetch("x", { "content-length": "2000000" });
    const res = await meteredFetch("https://api.example.com/releases/latest");
    // Caller still receives the real (stub) body untouched.
    expect(await res.text()).toBe("x");

    await settleWireMeterResponses();
    const snap = snapshotAndResetWireBytes();
    expect(snap.byKey["api.example.com|GET|/releases/latest"]?.respBytes).toBe(1);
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
    expect(snap.byKey["rpc.example.com|POST|rpc:getAccountInfo"]?.count).toBe(2);
    expect(snap.byKey["rpc.example.com|POST|rpc:getAccountInfo"]?.respBytes).toBe(
      new TextEncoder().encode(RPC_RESP).byteLength * 2,
    );
    expect(snap.byKey["dlmm.datapi.meteora.ag|GET|/pools"]?.count).toBe(1);
    const encoder = new TextEncoder();
    const rpcRequestBytes =
      encoder.encode(RPC_BODY).byteLength +
      encoder.encode("https://rpc.example.com/").byteLength +
      4 +
      16;
    const restRequestBytes =
      encoder.encode("https://dlmm.datapi.meteora.ag/pools?page=1").byteLength + 3 + 16;
    const responseBytes = encoder.encode(RPC_RESP).byteLength;
    expect(snap.totals).toEqual({
      count: 3,
      reqBytes: rpcRequestBytes * 2 + restRequestBytes,
      respBytes: responseBytes * 3,
      totalBytes: rpcRequestBytes * 2 + restRequestBytes + responseBytes * 3,
    });
    expect(snap.byKey["rpc.example.com|POST|rpc:getAccountInfo"]).toEqual({
      count: 2,
      reqBytes: rpcRequestBytes * 2,
      respBytes: responseBytes * 2,
      totalBytes: (rpcRequestBytes + responseBytes) * 2,
    });
    expect(snap.byKey["dlmm.datapi.meteora.ag|GET|/pools"]).toEqual({
      count: 1,
      reqBytes: restRequestBytes,
      respBytes: responseBytes,
      totalBytes: restRequestBytes + responseBytes,
    });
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
    expect(snapshotAndResetWireBytes().byKey["api.example.com|GET|/compressed"]?.respBytes).toBe(8);
  });

  it("counts HEAD responses as bodyless even with a large content-length", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { headers: { "content-length": "2000000" } })),
    );
    await meteredFetch("https://api.example.com/head", { method: "HEAD" });
    await settleWireMeterResponses();
    expect(snapshotAndResetWireBytes().byKey["api.example.com|HEAD|/head"]?.respBytes).toBe(0);
  });
});
