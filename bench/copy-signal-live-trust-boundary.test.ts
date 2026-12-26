/**
 * #616: CopySignalLive (v1 feed consumer) trust-boundary tests.
 *
 * The consumer is advisory and fail-open: anything untrusted, stale,
 * future-dated, replayed, or unfetchable must yield no boost rather than an
 * error or a fabricated signal. These tests drive the real Effect service
 * over a stubbed global fetch and pin the allowlist / pool / staleness /
 * dedup / cache boundaries of `getBoost`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as fc from "fast-check";
import { CopySignalLive } from "../engine/copy-trading-signals.js";
import { CopySignalService } from "../engine/services.js";
import { ConfigService } from "../engine/config-service.js";
import type { CopySignalResult } from "../engine/contracts/market-and-external.js";
import type { JsonValue } from "../engine/types.js";
import { defaultAppConfig } from "./helpers.js";

const NOW = 1_800_000_000_000;
const STALE_MS = 60_000;
const POOL = "pool-a";
const OTHER_POOL = "pool-b";
// Valid per the consumer's base58 wallet pattern (32 chars, no 0/O/I/l).
const WALLET_A = "1".repeat(32);
const WALLET_B = "2".repeat(32);
const WALLET_STRANGER = "3".repeat(32);

type FetchImpl = (...args: Parameters<typeof fetch>) => Promise<Response>;

interface ObservationFixture {
  readonly wallet?: JsonValue;
  readonly poolAddress?: JsonValue;
  readonly action?: JsonValue;
  readonly confidence?: JsonValue;
  readonly observedAt?: JsonValue;
  readonly signature?: JsonValue;
}

function observation(overrides: ObservationFixture = {}) {
  return {
    wallet: WALLET_A,
    poolAddress: POOL,
    action: "ENTER",
    confidence: 0.9,
    observedAt: NOW - 1_000,
    ...overrides,
  };
}

function jsonResponse(payload: JsonValue): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

interface BoostRun {
  readonly results: ReadonlyArray<CopySignalResult>;
  readonly fetchCount: () => number;
}

/**
 * Run a sequence of getBoost calls against ONE service instance (so the
 * feed cache / failure backoff closure is shared across the sequence,
 * exactly as in a scan cycle).
 */
async function runBoosts(
  fetchImpl: FetchImpl,
  calls: ReadonlyArray<{ readonly pool: string; readonly now: number }>,
  configOverrides: Parameters<typeof defaultAppConfig>[0] = {},
): Promise<BoostRun> {
  const fetchMock = vi.fn(fetchImpl);
  vi.stubGlobal("fetch", fetchMock);
  const config = defaultAppConfig({
    copySignalsEnabled: true,
    copySignalsEndpoint: "https://feed.example.com/signals",
    copySignalsToken: "feed-token",
    copySignalWallets: [WALLET_A, WALLET_B],
    copySignalsStaleMs: STALE_MS,
    copySignalsMaxBoost: 0.05,
    ...configOverrides,
  });
  const layer = Layer.provide(CopySignalLive, Layer.succeed(ConfigService, config));
  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const signals = yield* CopySignalService;
      const out: CopySignalResult[] = [];
      for (const call of calls) {
        out.push(yield* signals.getBoost(call.pool, call.now));
      }
      return out;
    }).pipe(Effect.provide(layer)),
  );
  return { results, fetchCount: () => fetchMock.mock.calls.length };
}

const once =
  (payload: JsonValue): FetchImpl =>
  async () =>
    jsonResponse(payload);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CopySignalLive getBoost trust boundary (table)", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly payload: JsonValue;
    readonly pool?: string;
    readonly now?: number;
    readonly wallets?: ReadonlyArray<string>;
    readonly expected: CopySignalResult;
  }> = [
    {
      name: "allowlisted wallet on the queried pool boosts",
      payload: [observation()],
      expected: { boost: 0.05, wallets: [WALLET_A], ignored: 0 },
    },
    {
      name: "non-allowlisted wallet never boosts",
      payload: [observation({ wallet: WALLET_STRANGER })],
      expected: { boost: 0, wallets: [], ignored: 1 },
    },
    {
      name: "allowlisted wallet on a different pool never boosts this pool",
      payload: [observation({ poolAddress: OTHER_POOL })],
      expected: { boost: 0, wallets: [], ignored: 1 },
    },
    {
      name: "observedAt exactly now (age 0) boosts",
      payload: [observation({ observedAt: NOW })],
      expected: { boost: 0.05, wallets: [WALLET_A], ignored: 0 },
    },
    {
      name: "future observedAt by 1ms never boosts (no future-skew allowance in v1)",
      payload: [observation({ observedAt: NOW + 1 })],
      expected: { boost: 0, wallets: [], ignored: 1 },
    },
    {
      name: "observedAt exactly at the staleness boundary still boosts",
      payload: [observation({ observedAt: NOW - STALE_MS })],
      expected: { boost: 0.05, wallets: [WALLET_A], ignored: 0 },
    },
    {
      name: "observedAt 1ms past the staleness boundary never boosts",
      payload: [observation({ observedAt: NOW - STALE_MS - 1 })],
      expected: { boost: 0, wallets: [], ignored: 1 },
    },
    {
      name: "HOLD and REBALANCE observations boost like ENTER (advisory only)",
      payload: [
        observation({ action: "HOLD" }),
        observation({ wallet: WALLET_B, action: "REBALANCE", observedAt: NOW - 500 }),
      ],
      expected: { boost: 0.05, wallets: [WALLET_A, WALLET_B], ignored: 0 },
    },
    {
      name: "EXIT observations are dropped at parse time and never boost",
      payload: [observation({ action: "EXIT" })],
      expected: { boost: 0, wallets: [], ignored: 0 },
    },
    {
      name: "malformed wallet is dropped at parse time (not counted as ignored)",
      payload: [observation({ wallet: "not-a-wallet" })],
      expected: { boost: 0, wallets: [], ignored: 0 },
    },
    {
      name: "out-of-range confidence is dropped at parse time",
      payload: [observation({ confidence: 1.1 }), observation({ confidence: -0.1 })],
      expected: { boost: 0, wallets: [], ignored: 0 },
    },
    {
      name: "empty poolAddress is dropped at parse time",
      payload: [observation({ poolAddress: "" })],
      expected: { boost: 0, wallets: [], ignored: 0 },
    },
    {
      name: "exact duplicate unsigned observation is ignored (replay)",
      payload: [observation(), observation()],
      expected: { boost: 0.05, wallets: [WALLET_A], ignored: 1 },
    },
    {
      name: "duplicate signed observation (same signature) is ignored (replay)",
      payload: [
        observation({ signature: "sig-1" }),
        observation({ signature: "sig-1", observedAt: NOW - 100 }),
      ],
      expected: { boost: 0.05, wallets: [WALLET_A], ignored: 1 },
    },
    {
      name: "a stale signed observation consumes its signature; a re-dated copy cannot resurrect it",
      payload: [
        observation({ signature: "sig-1", observedAt: NOW - STALE_MS - 1 }),
        observation({ signature: "sig-1", observedAt: NOW - 100 }),
      ],
      expected: { boost: 0, wallets: [], ignored: 2 },
    },
    {
      name: "distinct signatures from one wallet dedupe to one wallet entry (no stacked boost)",
      payload: [observation({ signature: "sig-1" }), observation({ signature: "sig-2" })],
      expected: { boost: 0.05, wallets: [WALLET_A], ignored: 0 },
    },
    {
      name: "unsigned observations differing only in confidence still dedupe on observedAt",
      payload: [observation({ confidence: 0.9 }), observation({ confidence: 0.1 })],
      expected: { boost: 0.05, wallets: [WALLET_A], ignored: 1 },
    },
    {
      name: "unsigned observations at different fresh observedAt are distinct observations",
      payload: [observation({ observedAt: NOW - 2_000 }), observation({ observedAt: NOW - 1_000 })],
      expected: { boost: 0.05, wallets: [WALLET_A], ignored: 0 },
    },
    {
      name: "valid observation survives alongside rejected ones; ignored counts the parsed rejections",
      payload: [
        observation(),
        observation({ wallet: WALLET_STRANGER }),
        observation({ poolAddress: OTHER_POOL, observedAt: NOW - 500 }),
      ],
      expected: { boost: 0.05, wallets: [WALLET_A], ignored: 2 },
    },
    {
      name: "two allowlisted wallets boost is still hard-capped at 0.05",
      payload: [observation(), observation({ wallet: WALLET_B, observedAt: NOW - 500 })],
      expected: { boost: 0.05, wallets: [WALLET_A, WALLET_B], ignored: 0 },
    },
  ];

  it.each(cases)("$name", async (testCase) => {
    const run = await runBoosts(once(testCase.payload), [
      { pool: testCase.pool ?? POOL, now: testCase.now ?? NOW },
    ]);
    expect(run.results[0]).toEqual(testCase.expected);
  });

  it("honours a configured maxBoost below the hard cap and still reports the wallet", async () => {
    const run = await runBoosts(once([observation()]), [{ pool: POOL, now: NOW }], {
      copySignalsMaxBoost: 0.02,
    });
    expect(run.results[0]).toEqual({ boost: 0.02, wallets: [WALLET_A], ignored: 0 });
  });

  it("a configured maxBoost above 0.05 never raises the hard cap", async () => {
    const run = await runBoosts(once([observation()]), [{ pool: POOL, now: NOW }], {
      copySignalsMaxBoost: 0.5,
    });
    expect(run.results[0]?.boost).toBe(0.05);
  });

  it("maxBoost 0 suppresses the boost but still reports the matched wallet", async () => {
    const run = await runBoosts(once([observation()]), [{ pool: POOL, now: NOW }], {
      copySignalsMaxBoost: 0,
    });
    expect(run.results[0]).toEqual({ boost: 0, wallets: [WALLET_A], ignored: 0 });
  });
});

describe("CopySignalLive fail-open feed handling", () => {
  const payloadCases: ReadonlyArray<{ readonly name: string; readonly payload: JsonValue }> = [
    { name: "array payload", payload: [observation()] },
    { name: "signals-wrapped payload", payload: { signals: [observation()] } },
  ];

  it.each(payloadCases)("$name yields a boost", async ({ payload }) => {
    const run = await runBoosts(once(payload), [{ pool: POOL, now: NOW }]);
    expect(run.results[0]?.boost).toBe(0.05);
  });

  const emptyCases: ReadonlyArray<{ readonly name: string; readonly payload: JsonValue }> = [
    { name: "null payload", payload: null },
    { name: "numeric payload", payload: 42 },
    { name: "string payload", payload: "signals" },
    { name: "object without signals", payload: { other: [] } },
    { name: "non-array signals field", payload: { signals: "nope" } },
    { name: "empty array", payload: [] },
    {
      name: "array of only malformed entries",
      payload: [null, 42, "x", { wallet: 1 }, []],
    },
  ];

  it.each(emptyCases)("$name yields no boost and does not throw", async ({ payload }) => {
    const run = await runBoosts(once(payload), [{ pool: POOL, now: NOW }]);
    expect(run.results[0]).toEqual({ boost: 0, wallets: [], ignored: 0 });
  });

  it("malformed entries mixed with a valid one are dropped without counting as ignored", async () => {
    const run = await runBoosts(once({ signals: [null, observation(), { bad: true }] }), [
      { pool: POOL, now: NOW },
    ]);
    expect(run.results[0]).toEqual({ boost: 0.05, wallets: [WALLET_A], ignored: 0 });
  });

  const failureCases: ReadonlyArray<{
    readonly name: string;
    readonly fetchImpl: FetchImpl;
  }> = [
    {
      name: "HTTP 401 from the feed",
      fetchImpl: async () => new Response("unauthorized", { status: 401 }),
    },
    {
      name: "HTTP 503 from the feed",
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    },
    {
      name: "HTTP 404 from the feed",
      fetchImpl: async () => new Response("missing", { status: 404 }),
    },
    {
      name: "invalid JSON body",
      fetchImpl: async () => new Response("{not json", { status: 200 }),
    },
    {
      name: "network-level fetch rejection",
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    },
  ];

  it.each(failureCases)("$name fails open with no boost", async ({ fetchImpl }) => {
    const run = await runBoosts(fetchImpl, [{ pool: POOL, now: NOW }]);
    expect(run.results[0]).toEqual({ boost: 0, wallets: [], ignored: 0 });
  });

  const disabledCases: ReadonlyArray<{
    readonly name: string;
    readonly overrides: Parameters<typeof defaultAppConfig>[0];
  }> = [
    { name: "disabled", overrides: { copySignalsEnabled: false } },
    { name: "empty endpoint", overrides: { copySignalsEndpoint: "" } },
    { name: "empty wallet allowlist", overrides: { copySignalWallets: [] } },
  ];

  it.each(disabledCases)("$name never fetches and never boosts", async ({ overrides }) => {
    const run = await runBoosts(once([observation()]), [{ pool: POOL, now: NOW }], overrides);
    expect(run.results[0]).toEqual({ boost: 0, wallets: [], ignored: 0 });
    expect(run.fetchCount()).toBe(0);
  });
});

describe("CopySignalLive feed cache boundaries", () => {
  it("serves the cached feed inside the staleness window and refetches at its boundary", async () => {
    // observedAt = NOW so the observation itself is exactly at the
    // staleness boundary (still valid) when the cache expires.
    const run = await runBoosts(once([observation({ observedAt: NOW })]), [
      { pool: POOL, now: NOW },
      { pool: POOL, now: NOW + STALE_MS - 1 },
      { pool: POOL, now: NOW + STALE_MS },
      { pool: POOL, now: NOW + STALE_MS + 1_000 },
    ]);
    expect(run.results.map((r) => r.boost)).toEqual([0.05, 0.05, 0.05, 0]);
    expect(run.results[3]).toEqual({ boost: 0, wallets: [], ignored: 1 });
    // Fetches at NOW and at the boundary NOW+STALE_MS only.
    expect(run.fetchCount()).toBe(2);
  });

  it("refetches when the clock moves backwards instead of serving a future-dated cache entry", async () => {
    const run = await runBoosts(once([observation({ observedAt: NOW - 10_000 })]), [
      { pool: POOL, now: NOW },
      { pool: POOL, now: NOW - 5_000 },
    ]);
    expect(run.results.map((r) => r.boost)).toEqual([0.05, 0.05]);
    expect(run.fetchCount()).toBe(2);
  });

  it("does not refetch during failure backoff but does at retryAt (single instance)", async () => {
    let failing = true;
    const fetchImpl: FetchImpl = async () =>
      failing
        ? new Response("unavailable", { status: 503 })
        : jsonResponse([observation({ observedAt: NOW + 30_000 })]);
    const fetchMock = vi.fn(fetchImpl);
    vi.stubGlobal("fetch", fetchMock);
    const config = defaultAppConfig({
      copySignalsEnabled: true,
      copySignalsEndpoint: "https://feed.example.com/signals",
      copySignalsToken: "feed-token",
      copySignalWallets: [WALLET_A],
      copySignalsStaleMs: STALE_MS,
      copySignalsMaxBoost: 0.05,
    });
    const layer = Layer.provide(CopySignalLive, Layer.succeed(ConfigService, config));
    const boosts = await Effect.runPromise(
      Effect.gen(function* () {
        const signals = yield* CopySignalService;
        const first = yield* signals.getBoost(POOL, NOW);
        const during = yield* signals.getBoost(POOL, NOW + 29_999);
        expect(fetchMock.mock.calls.length).toBe(1);
        failing = false;
        const atBoundary = yield* signals.getBoost(POOL, NOW + 30_000);
        return [first.boost, during.boost, atBoundary.boost];
      }).pipe(Effect.provide(layer)),
    );
    expect(boosts).toEqual([0, 0, 0.05]);
    expect(fetchMock.mock.calls.length).toBe(2);
  });
});

describe("CopySignalLive getBoost property", () => {
  it("boosts iff allowlisted, pool-matched, and age within [0, staleMs] (fast-check)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: -STALE_MS - 5_000, max: STALE_MS + 5_000 }),
        fc.boolean(),
        fc.boolean(),
        async (ageMs, allowlisted, poolMatches) => {
          const obs = observation({
            wallet: allowlisted ? WALLET_A : WALLET_STRANGER,
            poolAddress: poolMatches ? POOL : OTHER_POOL,
            observedAt: NOW - ageMs,
          });
          const run = await runBoosts(once([obs]), [{ pool: POOL, now: NOW }]);
          const valid = allowlisted && poolMatches && ageMs >= 0 && ageMs <= STALE_MS;
          expect(run.results[0]).toEqual({
            boost: valid ? 0.05 : 0,
            wallets: valid ? [WALLET_A] : [],
            ignored: valid ? 0 : 1,
          });
        },
      ),
      { numRuns: 60 },
    );
  });
});
