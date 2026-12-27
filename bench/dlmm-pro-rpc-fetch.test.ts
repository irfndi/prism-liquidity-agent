import { describe, expect, it } from "vitest";
import type { RpcFetch } from "../engine/rpc-request-deadline.js";
import {
  createPacedRpcFetch,
  type PacedRpcRetryEvent,
} from "../engine/venues/dlmm-pro-rpc-fetch.js";

const PRIMARY = "https://primary.rpc.example.invalid/rpc?api-key=secret-primary";
const FALLBACK = "https://fallback.rpc.example.invalid/rpc?api-key=secret-fallback";
const SECOND_FALLBACK = "https://fallback-two.rpc.example.invalid/rpc?api-key=secret-third";

function jsonResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

interface FakeClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly sleeps: number[];
  readonly current: () => number;
}

function fakeClock(startAt = 0): FakeClock {
  let current = startAt;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleep: async (ms) => {
      sleeps.push(ms);
      current += ms;
    },
    sleeps,
    current: () => current,
  };
}

interface FetchCall {
  readonly url: string;
  readonly at: number;
}

interface RecordingFetch {
  readonly fetchImpl: RpcFetch;
  readonly calls: FetchCall[];
}

function recordingFetch(
  clock: Pick<FakeClock, "now">,
  respond: (call: FetchCall, index: number) => Response,
): RecordingFetch {
  const calls: FetchCall[] = [];
  const fetchImpl: RpcFetch = async (input) => {
    const url =
      input instanceof URL ? input.toString() : input instanceof Request ? input.url : input;
    const call = { url, at: clock.now() };
    calls.push(call);
    return respond(call, calls.length - 1);
  };
  return { fetchImpl, calls };
}

describe("createPacedRpcFetch: request pacing", () => {
  it("spaces concurrent requests by at least minIntervalMs", async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = recordingFetch(clock, () => jsonResponse(200));
    const paced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      minIntervalMs: 250,
      baseFetch: fetchImpl,
      now: clock.now,
      sleep: clock.sleep,
    });
    const responses = await Promise.all([
      paced(PRIMARY, { method: "POST" }),
      paced(PRIMARY, { method: "POST" }),
      paced(PRIMARY, { method: "POST" }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(calls.map((call) => call.at)).toEqual([0, 250, 500]);
    expect(clock.sleeps).toEqual([250, 250]);
  });

  it("spaces sequential requests and skips pacing at minIntervalMs = 0", async () => {
    const pacedClock = fakeClock();
    const pacedCalls = recordingFetch(pacedClock, () => jsonResponse(200));
    const paced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      minIntervalMs: 400,
      baseFetch: pacedCalls.fetchImpl,
      now: pacedClock.now,
      sleep: pacedClock.sleep,
    });
    await paced(PRIMARY, { method: "POST" });
    await paced(PRIMARY, { method: "POST" });
    expect(pacedCalls.calls.map((call) => call.at)).toEqual([0, 400]);
    expect(pacedClock.sleeps).toEqual([400]);

    const offClock = fakeClock();
    const offCalls = recordingFetch(offClock, () => jsonResponse(200));
    const off = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      minIntervalMs: 0,
      baseFetch: offCalls.fetchImpl,
      now: offClock.now,
      sleep: offClock.sleep,
    });
    await off(PRIMARY, { method: "POST" });
    await off(PRIMARY, { method: "POST" });
    expect(offCalls.calls.map((call) => call.at)).toEqual([0, 0]);
    expect(offClock.sleeps).toEqual([]);
  });

  it("falls back to a 500 ms floor for a non-finite configured interval", async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = recordingFetch(clock, () => jsonResponse(200));
    const paced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      minIntervalMs: Number.NaN,
      baseFetch: fetchImpl,
      now: clock.now,
      sleep: clock.sleep,
    });
    await paced(PRIMARY, { method: "POST" });
    await paced(PRIMARY, { method: "POST" });
    expect(calls.map((call) => call.at)).toEqual([0, 500]);
  });
});

describe("createPacedRpcFetch: 429 backoff", () => {
  it("honours Retry-After, then exponential backoff, and succeeds after two 429s", async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = recordingFetch(clock, (_call, index) => {
      if (index === 0) return jsonResponse(429, { "retry-after": "2" });
      if (index === 1) return jsonResponse(429);
      return jsonResponse(200);
    });
    const retries: PacedRpcRetryEvent[] = [];
    const paced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      minIntervalMs: 0,
      baseFetch: fetchImpl,
      now: clock.now,
      sleep: clock.sleep,
      onRetry: (event) => retries.push(event),
    });
    const response = await paced(PRIMARY, { method: "POST" });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(3);
    // Retry-After: 2 s (capped at the 2.4 s max), then 600 ms * 2^1.
    expect(clock.sleeps).toEqual([2_000, 1_200]);
    expect(retries.map((event) => event.status)).toEqual([429, 429]);
    expect(retries.map((event) => event.waitMs)).toEqual([2_000, 1_200]);
  });

  it("exhausts the retry budget and returns the final 429 response", async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = recordingFetch(clock, () => jsonResponse(429));
    const paced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      minIntervalMs: 0,
      baseFetch: fetchImpl,
      maxRetries: 2,
      now: clock.now,
      sleep: clock.sleep,
    });
    const response = await paced(PRIMARY, { method: "POST" });
    expect(response.status).toBe(429);
    expect(calls).toHaveLength(3);
    expect(clock.sleeps).toEqual([600, 1_200]);
  });

  it("caps Retry-After at maxBackoffMs", async () => {
    const clock = fakeClock();
    const { fetchImpl } = recordingFetch(clock, (_call, index) =>
      index === 0 ? jsonResponse(429, { "retry-after": "120" }) : jsonResponse(200),
    );
    const paced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      minIntervalMs: 0,
      baseFetch: fetchImpl,
      maxBackoffMs: 900,
      now: clock.now,
      sleep: clock.sleep,
    });
    await paced(PRIMARY, { method: "POST" });
    expect(clock.sleeps).toEqual([900]);
  });
});

describe("createPacedRpcFetch: fallback legs and write safety", () => {
  it("rotates reads onto the next fallback leg after a 429 and a 5xx", async () => {
    const readBody = JSON.stringify({ jsonrpc: "2.0", method: "getAccountInfo", id: 1 });
    for (const status of [429, 503]) {
      const clock = fakeClock();
      const { fetchImpl, calls } = recordingFetch(clock, (call) =>
        call.url === PRIMARY ? jsonResponse(status) : jsonResponse(200),
      );
      const paced = createPacedRpcFetch({
        primaryUrl: PRIMARY,
        fallbackUrls: [FALLBACK, SECOND_FALLBACK],
        minIntervalMs: 0,
        baseFetch: fetchImpl,
        now: clock.now,
        sleep: clock.sleep,
      });
      const response = await paced(PRIMARY, { method: "POST", body: readBody });
      expect(response.status).toBe(200);
      expect(calls.map((call) => call.url)).toEqual([PRIMARY, FALLBACK]);
    }
  });

  it("retries a write only on 429, never on a 5xx", async () => {
    const readBody = JSON.stringify({ jsonrpc: "2.0", method: "getLatestBlockhash", id: 1 });
    const writeBody = JSON.stringify({ jsonrpc: "2.0", method: "sendTransaction", id: 1 });

    const throttledClock = fakeClock();
    const throttled = recordingFetch(throttledClock, (call) =>
      call.url === PRIMARY ? jsonResponse(429) : jsonResponse(200),
    );
    const writePaced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      fallbackUrls: [FALLBACK],
      minIntervalMs: 0,
      baseFetch: throttled.fetchImpl,
      now: throttledClock.now,
      sleep: throttledClock.sleep,
    });
    const writeResponse = await writePaced(PRIMARY, { method: "POST", body: writeBody });
    expect(writeResponse.status).toBe(200);
    expect(throttled.calls.map((call) => call.url)).toEqual([PRIMARY, FALLBACK]);

    const failingClock = fakeClock();
    const failing = recordingFetch(failingClock, () => jsonResponse(503));
    const writeNoRetry = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      fallbackUrls: [FALLBACK],
      minIntervalMs: 0,
      baseFetch: failing.fetchImpl,
      now: failingClock.now,
      sleep: failingClock.sleep,
    });
    const failed = await writeNoRetry(PRIMARY, { method: "POST", body: writeBody });
    expect(failed.status).toBe(503);
    expect(failing.calls).toHaveLength(1);
    expect(failingClock.sleeps).toEqual([]);

    // Reads still retry the same 5xx.
    const readClock = fakeClock();
    const read = recordingFetch(readClock, () => jsonResponse(503));
    const readPaced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      minIntervalMs: 0,
      baseFetch: read.fetchImpl,
      maxRetries: 1,
      now: readClock.now,
      sleep: readClock.sleep,
    });
    await readPaced(PRIMARY, { method: "POST", body: readBody });
    expect(read.calls).toHaveLength(2);
  });

  it("never rewrites a request that does not target the primary endpoint", async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = recordingFetch(clock, () => jsonResponse(429));
    const paced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      fallbackUrls: [FALLBACK],
      minIntervalMs: 0,
      baseFetch: fetchImpl,
      maxRetries: 1,
      now: clock.now,
      sleep: clock.sleep,
    });
    await paced(SECOND_FALLBACK, { method: "POST" });
    expect(calls.map((call) => call.url)).toEqual([SECOND_FALLBACK, SECOND_FALLBACK]);
  });
});

describe("createPacedRpcFetch: no credential leakage", () => {
  it("keeps retry events free of endpoint URLs and API keys", async () => {
    const clock = fakeClock();
    const { fetchImpl } = recordingFetch(clock, (_call, index) =>
      index === 0 ? jsonResponse(429) : jsonResponse(200),
    );
    const retries: PacedRpcRetryEvent[] = [];
    const paced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      fallbackUrls: [FALLBACK],
      minIntervalMs: 0,
      baseFetch: fetchImpl,
      now: clock.now,
      sleep: clock.sleep,
      onRetry: (event) => retries.push(event),
    });
    await paced(PRIMARY, { method: "POST" });
    const serialized = JSON.stringify(retries);
    expect(serialized).not.toContain("example.invalid");
    expect(serialized).not.toContain("api-key");
    expect(serialized).not.toContain("secret");
    expect(retries).toEqual([{ attempt: 0, status: 429, waitMs: 600, leg: 0 }]);
  });

  it("surfaces a transport failure unchanged (the wrapper adds no URL context)", async () => {
    const clock = fakeClock();
    const failure = new Error("fetch failed");
    const paced = createPacedRpcFetch({
      primaryUrl: PRIMARY,
      minIntervalMs: 0,
      baseFetch: async () => {
        throw failure;
      },
      now: clock.now,
      sleep: clock.sleep,
    });
    await expect(paced(PRIMARY, { method: "POST" })).rejects.toBe(failure);
  });
});
