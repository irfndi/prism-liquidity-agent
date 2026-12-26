import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  applyCopySignalBoost,
  CopySignalLive,
  copySignalFetchInit,
  parseCopySignalPayload,
} from "../engine/copy-trading-signals.js";
import { CopySignalService } from "../engine/services.js";
import { ConfigService } from "../engine/config-service.js";
import { defaultAppConfig } from "./helpers.js";
import type { AgentDecision } from "../engine/types.js";

const wallet = "11111111111111111111111111111111";
const baseDecision = (action: AgentDecision["action"]): AgentDecision => ({
  action,
  poolAddress: "pool",
  confidence: 0.7,
  reasoning: "base",
});

describe("copy-trading signals", () => {
  it("boosts an eligible decision without exceeding the cap", () => {
    const result = applyCopySignalBoost(baseDecision("ENTER"), {
      boost: 0.2,
      wallets: [wallet],
      ignored: 0,
    });
    expect(result.confidence).toBe(0.75);
    expect(result.reasoning).toContain("copy-signal");
  });

  it("does not change deterministic EXIT decisions", () => {
    const result = applyCopySignalBoost(baseDecision("EXIT"), {
      boost: 0.05,
      wallets: [wallet],
      ignored: 0,
    });
    expect(result).toEqual(baseDecision("EXIT"));
  });

  it("ignores malformed and duplicate observations at the boundary", () => {
    const parsed = parseCopySignalPayload([
      { wallet, poolAddress: "pool", action: "ENTER", confidence: 0.8, observedAt: 1000 },
      { wallet, poolAddress: "pool", action: "INVALID", confidence: 0.8, observedAt: 1000 },
      {
        wallet: "not-a-wallet",
        poolAddress: "pool",
        action: "ENTER",
        confidence: 0.8,
        observedAt: 1000,
      },
    ]);
    expect(parsed).toHaveLength(1);
  });

  it("projects boost and staleness from the shared config on every call", async () => {
    const config = defaultAppConfig({
      copySignalsEnabled: true,
      copySignalsEndpoint: "https://feed.example.com/signals",
      copySignalsToken: "feed-token",
      copySignalWallets: [wallet],
      copySignalsStaleMs: 60_000,
      copySignalsMaxBoost: 0.05,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify([
              {
                wallet,
                poolAddress: "pool",
                action: "ENTER",
                confidence: 0.8,
                observedAt: Date.now() - 2_000,
              },
            ]),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    try {
      const layer = Layer.provide(CopySignalLive, Layer.succeed(ConfigService, config));
      const getBoost = () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const signals = yield* CopySignalService;
            return yield* signals.getBoost("pool", Date.now());
          }).pipe(Effect.provide(layer)),
        );
      expect((await getBoost()).boost).toBe(0.05);
      // A hot reload mutates the shared object; the next call must honor it.
      Object.assign(config, { copySignalsMaxBoost: 0 });
      expect((await getBoost()).boost).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends the bearer token only over HTTPS or to a loopback endpoint", () => {
    const tok = { token: "s3cret-token" };
    expect(
      copySignalFetchInit({ ...tok, endpoint: "http://127.0.0.1:18793/signals" }).headers,
    ).toEqual({ Authorization: "Bearer s3cret-token" });
    expect(
      copySignalFetchInit({ ...tok, endpoint: "https://feed.example.com/signals" }).headers,
    ).toEqual({ Authorization: "Bearer s3cret-token" });
    // Cleartext to a remote host must never carry the bearer token.
    expect(
      copySignalFetchInit({ ...tok, endpoint: "http://feed.example.com/signals" }).headers,
    ).toEqual({});
    expect(
      copySignalFetchInit({ token: "", endpoint: "https://feed.example.com/signals" }).headers,
    ).toEqual({});
    expect(copySignalFetchInit({ ...tok, endpoint: "not a url" }).headers).toEqual({});
  });

  it("wires the bearer header through the live client fetch", async () => {
    const now = 1_800_000_000_000;
    const seen: Array<RequestInit | undefined> = [];
    const fetchMock = vi.fn(async (...args: Parameters<typeof fetch>) => {
      seen.push(args[1]);
      return {
        ok: true,
        json: async () => ({
          signals: [
            { wallet, poolAddress: "pool", action: "ENTER", confidence: 0.9, observedAt: now },
          ],
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const layer = Layer.provide(
        CopySignalLive,
        Layer.succeed(
          ConfigService,
          defaultAppConfig({
            copySignalsEnabled: true,
            copySignalsEndpoint: "http://127.0.0.1:18793/signals",
            copySignalsToken: "s3cret-token",
            copySignalWallets: [wallet],
          }),
        ),
      );
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* CopySignalService;
          return yield* svc.getBoost("pool", now);
        }).pipe(Effect.provide(layer)),
      );
      expect(result.boost).toBeGreaterThan(0);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]?.headers).toEqual({ Authorization: "Bearer s3cret-token" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("negative-caches a feed fetch failure across pool decisions, then retries after backoff", async () => {
    const now = 1_800_000_000_000;
    let fail = true;
    const fetchMock = vi.fn(async () =>
      fail
        ? new Response("upstream unavailable", { status: 503 })
        : new Response(
            JSON.stringify({
              signals: [
                {
                  wallet,
                  poolAddress: "pool",
                  action: "ENTER",
                  confidence: 0.9,
                  observedAt: now + 31_000,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const config = defaultAppConfig({
        copySignalsEnabled: true,
        copySignalsEndpoint: "https://feed.example.com/signals",
        copySignalsToken: "feed-token",
        copySignalWallets: [wallet],
        copySignalsStaleMs: 60_000,
        copySignalsMaxBoost: 0.05,
      });
      const layer = Layer.provide(CopySignalLive, Layer.succeed(ConfigService, config));
      const results = await Effect.runPromise(
        Effect.gen(function* () {
          const signals = yield* CopySignalService;
          // First decision fails once; subsequent pools in the cycle reuse the
          // failure backoff instead of each paying a fetch timeout/retry budget.
          const a = yield* signals.getBoost("pool-a", now);
          const b = yield* signals.getBoost("pool-b", now + 1_000);
          const c = yield* signals.getBoost("pool-c", now + 10_000);
          expect([a.boost, b.boost, c.boost]).toEqual([0, 0, 0]);
          expect(fetchMock).toHaveBeenCalledTimes(1);
          // After the 30s failure backoff a fresh fetch recovers the feed.
          fail = false;
          const recovered = yield* signals.getBoost("pool", now + 31_000);
          return recovered;
        }).pipe(Effect.provide(layer)),
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(results.boost).toBe(0.05);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("invalidates the cached feed when the endpoint changes on hot reload", async () => {
    const now = 1_800_000_000_000;
    // copy-trading-signals always calls fetch with the configured endpoint string.
    const impl = vi.fn(async (url: string) => {
      return new Response(
        JSON.stringify({
          signals: [
            {
              wallet,
              poolAddress: url.includes("new-feed") ? "pool-b" : "pool-a",
              action: "ENTER",
              confidence: 0.9,
              observedAt: now,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", impl);
    try {
      const config = defaultAppConfig({
        copySignalsEnabled: true,
        copySignalsEndpoint: "https://feed.example.com/signals",
        copySignalsToken: "feed-token",
        copySignalWallets: [wallet],
        copySignalsStaleMs: 300_000,
        copySignalsMaxBoost: 0.05,
      });
      const layer = Layer.provide(CopySignalLive, Layer.succeed(ConfigService, config));
      const boosts = await Effect.runPromise(
        Effect.gen(function* () {
          const signals = yield* CopySignalService;
          const first = yield* signals.getBoost("pool-a", now);
          const cached = yield* signals.getBoost("pool-a", now);
          expect(impl).toHaveBeenCalledTimes(1);
          // Hot-reloaded endpoint must not keep serving the old feed's raw body.
          Object.assign(config, { copySignalsEndpoint: "https://new-feed.example.com/signals" });
          const oldPool = yield* signals.getBoost("pool-a", now);
          const newPool = yield* signals.getBoost("pool-b", now);
          return [first.boost, cached.boost, oldPool.boost, newPool.boost];
        }).pipe(Effect.provide(layer)),
      );
      expect(boosts).toEqual([0.05, 0.05, 0, 0.05]);
      expect(impl).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves disabled or zero-signal decisions unchanged", () => {
    const result = applyCopySignalBoost(baseDecision("HOLD"), {
      boost: 0,
      wallets: [],
      ignored: 2,
    });
    expect(result).toEqual(baseDecision("HOLD"));
  });
});
