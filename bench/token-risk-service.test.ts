import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  fetchTokenRisks,
  consultTokenRisks,
  prefetchTokenRisks,
  clearTokenRiskCache,
  type FetchLike,
  type TokenRiskConfigLike,
} from "../engine/token-risk-service.js";
import { clearGoPlusCache } from "../engine/goplus-token-security.js";

// All tests inject fetchImpl — NO live network. The Jupiter Tokens V2 contract
// was live-verified in the research wave (notepad R1); these lock the parse +
// cache + fail-open behavior against that fixed shape.

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ENABLED: TokenRiskConfigLike = {
  jupiterTokenRiskEnabled: true,
  jupiterTokenRiskCacheTtlMin: 30,
};

function okFetch(entries: ReadonlyArray<unknown>): FetchLike {
  return async () => new Response(JSON.stringify(entries), { status: 200 });
}

function failFetch(): FetchLike {
  return async () => {
    throw new Error("network down");
  };
}

interface EchoCounter {
  calls: number;
  queries: string[];
}

/** Fetch fake that echoes one verified entry per queried mint and records
 *  every request, so tests can assert batching by request count + contents. */
function echoFetch(counter: EchoCounter, options: { readonly delayMs?: number } = {}): FetchLike {
  return async (url) => {
    counter.calls += 1;
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    const query = new URL(String(url as unknown)).searchParams.get("query") ?? "";
    counter.queries.push(query);
    if (options.delayMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    const entries = query
      .split(",")
      .filter((mint) => mint.length > 0)
      .map((address) => ({ address, isVerified: true }));
    return new Response(JSON.stringify(entries), { status: 200 });
  };
}

function headerRecord(init: RequestInit | undefined): object {
  const headers = init?.headers;
  return headers !== null &&
    headers !== undefined &&
    !Array.isArray(headers) &&
    !(headers instanceof Headers)
    ? headers
    : {};
}

beforeEach(() => {
  clearTokenRiskCache();
  clearGoPlusCache();
});

describe("token-risk-service", () => {
  it("(1) parses a USDC-shaped payload into a fully-populated signal", async () => {
    const entries = [
      {
        address: USDC_MINT,
        symbol: "USDC",
        isVerified: true,
        organicScore: 100,
        organicScoreLabel: "high",
        mintAuthority: "BJE5MintAuthorityAddress111111111111111111",
        freezeAuthority: "7dGbFreezeAuthorityAddress1111111111111111",
        // audit PRESENT but without isSus — must read as NOT suspicious
        // (absence is not the same as a false flag).
        audit: { topHoldersPercentage: 26.84, devBalancePercentage: 2.6e-7 },
      },
    ];
    const result = await fetchTokenRisks([USDC_MINT], { fetchImpl: okFetch(entries) });
    const signal = result.get(USDC_MINT);
    expect(signal).toBeDefined();
    expect(signal!.isSus).toBe(false);
    expect(signal!.freezeAuthorityPresent).toBe(true);
    expect(signal!.mintAuthorityPresent).toBe(true);
    expect(signal!.isVerified).toBe(true);
    expect(signal!.organicScore).toBe(100);
    expect(signal!.organicScoreLabel).toBe("high");
  });

  it("(2) a 200 empty-array response leaves the mint absent from the map", async () => {
    const result = await fetchTokenRisks([USDC_MINT], { fetchImpl: okFetch([]) });
    expect(result.has(USDC_MINT)).toBe(false);
    expect(result.size).toBe(0);
  });

  it("(3) consult never throws on fetch failure — serves stale when cached, else empty", async () => {
    // Seed the cache for one mint via a working fetch.
    await consultTokenRisks([USDC_MINT], ENABLED, {
      fetchImpl: okFetch([{ address: USDC_MINT, isVerified: true }]),
    });
    const unknownMint = "UnknownMint1111111111111111111111111111111";
    // The next consult needs a fresh fetch (unknownMint missing) that throws:
    // the cached mint is served stale, the unknown mint stays absent, no throw.
    const stale = await consultTokenRisks([USDC_MINT, unknownMint], ENABLED, {
      fetchImpl: failFetch(),
    });
    expect(stale.get(USDC_MINT)?.isVerified).toBe(true);
    expect(stale.has(unknownMint)).toBe(false);

    // With no cache at all, failure yields an empty map (still no throw).
    clearTokenRiskCache();
    const empty = await consultTokenRisks([unknownMint], ENABLED, { fetchImpl: failFetch() });
    expect(empty.size).toBe(0);

    // A non-OK (e.g. 429) response is likewise swallowed.
    clearTokenRiskCache();
    const rateLimited = await consultTokenRisks([unknownMint], ENABLED, {
      fetchImpl: async () => new Response("rate limited", { status: 429 }),
    });
    expect(rateLimited.size).toBe(0);
  });

  it("(4) two consults within the TTL perform exactly ONE fetch", async () => {
    let calls = 0;
    const countingFetch: FetchLike = async () => {
      calls += 1;
      return new Response(JSON.stringify([{ address: USDC_MINT, isVerified: true }]), {
        status: 200,
      });
    };
    await consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: countingFetch });
    await consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: countingFetch });
    expect(calls).toBe(1);
  });

  it("(5) omits x-api-key on an empty key and sends it when configured", async () => {
    let captured: RequestInit | undefined;
    const capturingFetch: FetchLike = async (_url, init) => {
      captured = init;
      return new Response("[]", { status: 200 });
    };

    await fetchTokenRisks([USDC_MINT], { apiKey: "", fetchImpl: capturingFetch });
    expect(headerRecord(captured)).not.toHaveProperty("x-api-key");

    await fetchTokenRisks([USDC_MINT], { apiKey: "test-key", fetchImpl: capturingFetch });
    expect(headerRecord(captured)).toHaveProperty("x-api-key", "test-key");
  });

  it("(6) chunks 150 mints into two requests (100 + 50)", async () => {
    const urls: string[] = [];
    const capturingFetch: FetchLike = async (url) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      urls.push(String(url as unknown));
      return new Response("[]", { status: 200 });
    };
    const mints = Array.from({ length: 150 }, (_, i) => `Mint${i}`);
    await fetchTokenRisks(mints, { fetchImpl: capturingFetch });

    expect(urls.length).toBe(2);
    const firstCount = new URL(urls[0]!).searchParams.get("query")?.split(",").length ?? 0;
    const secondCount = new URL(urls[1]!).searchParams.get("query")?.split(",").length ?? 0;
    expect(firstCount).toBe(100);
    expect(secondCount).toBe(50);
  });

  it("(7) a disabled config performs zero fetches and returns an empty map", async () => {
    let calls = 0;
    const countingFetch: FetchLike = async () => {
      calls += 1;
      return new Response("[]", { status: 200 });
    };
    const result = await consultTokenRisks(
      [USDC_MINT],
      { jupiterTokenRiskEnabled: false },
      { fetchImpl: countingFetch },
    );
    expect(calls).toBe(0);
    expect(result.size).toBe(0);
  });

  it("(8) a mint omitted by a SUCCESSFUL refresh is negative-cached, unserved, and not re-queried", async () => {
    // Date-only fake timers: expire the seeded entry past the TTL without
    // touching real timers (AbortSignal.timeout stays real and unref'd).
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();

      // Given: the mint is cached as verified via a successful fetch.
      const seeded = await consultTokenRisks([USDC_MINT], ENABLED, {
        fetchImpl: okFetch([{ address: USDC_MINT, isVerified: true }]),
      });
      expect(seeded.get(USDC_MINT)?.isVerified).toBe(true);

      // Expire the verified entry so the next consult must re-fetch it.
      vi.setSystemTime(t0 + 31 * 60_000);

      let calls = 0;
      const omitFetch: FetchLike = async () => {
        calls += 1;
        return new Response("[]", { status: 200 }); // successful, but omits the mint
      };

      // When: the refresh succeeds yet omits the mint (verification revoked).
      const revoked = await consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: omitFetch });

      // Then: revoked verification is NOT served, and one fetch ran.
      expect(calls).toBe(1);
      expect(revoked.has(USDC_MINT)).toBe(false);

      // And: a third consult within the negative entry's TTL performs ZERO
      // additional fetches (count still 1) and still omits the mint.
      const third = await consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: omitFetch });
      expect(calls).toBe(1);
      expect(third.has(USDC_MINT)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("(9) a mint the API never returns is negative-cached so it is not re-queried every cycle", async () => {
    let calls = 0;
    const neverReturns: FetchLike = async () => {
      calls += 1;
      return new Response("[]", { status: 200 });
    };
    const novelMint = "NovelMint111111111111111111111111111111111";

    // Given/When: a never-before-seen mint the API omits → one fetch, absent.
    const first = await consultTokenRisks([novelMint], ENABLED, { fetchImpl: neverReturns });
    expect(calls).toBe(1);
    expect(first.has(novelMint)).toBe(false);

    // Then: a second consult within TTL stays absent and performs no new fetch.
    const second = await consultTokenRisks([novelMint], ENABLED, { fetchImpl: neverReturns });
    expect(calls).toBe(1);
    expect(second.has(novelMint)).toBe(false);
  });

  it("(10) fetchTokenRisks rejects when a 200 response body is a JSON object (non-array)", async () => {
    // A CDN/intermediary returning HTTP 200 with an error object must be a
    // failure, not an empty success — an empty success would negative-cache
    // every requested mint (dropping cached isSus for the whole TTL).
    const objectBodyFetch: FetchLike = async () =>
      new Response(JSON.stringify({ error: "maintenance" }), { status: 200 });

    await expect(fetchTokenRisks([USDC_MINT], { fetchImpl: objectBodyFetch })).rejects.toThrow(
      /non-array/,
    );
  });

  it("(11) a malformed 200-body refresh serves the stale isSus signal and never negative-caches", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();

      // Given: the mint is cached as suspicious via a successful fetch.
      const seeded = await consultTokenRisks([USDC_MINT], ENABLED, {
        fetchImpl: okFetch([{ address: USDC_MINT, audit: { isSus: true } }]),
      });
      expect(seeded.get(USDC_MINT)?.isSus).toBe(true);

      // Expire the entry so the next consult must re-fetch it.
      vi.setSystemTime(t0 + 31 * 60_000);

      let calls = 0;
      const malformedFetch: FetchLike = async () => {
        calls += 1;
        return new Response(JSON.stringify({ error: "maintenance" }), { status: 200 });
      };

      // When: the refresh comes back as a 200 non-array body → fetch fails →
      // consult fail-opens with the stale signal (no throw).
      const stale = await consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: malformedFetch });
      expect(calls).toBe(1);
      expect(stale.get(USDC_MINT)?.isSus).toBe(true);

      // Then: the mint was NOT negative-cached — a subsequent successful
      // refresh (still past the original TTL) reaches the network again and
      // updates the signal normally instead of being served as "unknown".
      vi.setSystemTime(t0 + 32 * 60_000);
      let refreshCalls = 0;
      const refreshFetch: FetchLike = async () => {
        refreshCalls += 1;
        return new Response(JSON.stringify([{ address: USDC_MINT, isVerified: true }]), {
          status: 200,
        });
      };
      const refreshed = await consultTokenRisks([USDC_MINT], ENABLED, {
        fetchImpl: refreshFetch,
      });
      expect(refreshCalls).toBe(1);
      expect(refreshed.get(USDC_MINT)?.isVerified).toBe(true);
      expect(refreshed.get(USDC_MINT)?.isSus).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("downgrades expired verification after refresh failure but retains stale hard-risk flags across repeated failed consults", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();
      await consultTokenRisks([USDC_MINT], ENABLED, {
        fetchImpl: okFetch([{ address: USDC_MINT, isVerified: true, audit: { isSus: true } }]),
      });

      // Two consecutive outage consults past TTL: pruning the expired entry on
      // the first failure would drop isSus for the second and fail open.
      for (const offsetMin of [31, 62]) {
        vi.setSystemTime(t0 + offsetMin * 60_000);
        const stale = await consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: failFetch() });
        expect(stale.get(USDC_MINT)?.isVerified).toBeNull();
        expect(stale.get(USDC_MINT)?.isSus).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("(12) a GoPlus hard-risk merges into the result even when Jupiter omits the mint", async () => {
    const jupiterFetch: FetchLike = async () => new Response("[]", { status: 200 });
    const goPlusFetch: FetchLike = async (input) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const url = String(input as unknown);
      if (url.includes("/api/v1/token")) {
        return new Response(JSON.stringify({ result: { access_token: "tok", expires_in: 3600 } }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({ result: { [USDC_MINT]: { closable: { status: "1" } } } }),
        { status: 200 },
      );
    };
    const config: TokenRiskConfigLike = {
      jupiterTokenRiskEnabled: true,
      goPlusApiKey: "app-key",
      goPlusApiSecret: "app-secret",
      goPlusTokenRiskEnabled: true,
    };
    const result = await consultTokenRisks([USDC_MINT], config, {
      fetchImpl: jupiterFetch,
      goPlusFetchImpl: goPlusFetch,
    });
    expect(result.get(USDC_MINT)?.goPlusHardRisk).toBe(
      "closable program (assets can be eliminated)",
    );
  });

  it("(13) GoPlus consults even when Jupiter is disabled (zero Jupiter fetches)", async () => {
    let jupiterCalls = 0;
    const jupiterFetch: FetchLike = async () => {
      jupiterCalls += 1;
      return new Response("[]", { status: 200 });
    };
    const goPlusFetch: FetchLike = async (input) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const url = String(input as unknown);
      if (url.includes("/api/v1/token")) {
        return new Response(JSON.stringify({ result: { access_token: "tok", expires_in: 3600 } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ result: { [USDC_MINT]: { none_transferable: "1" } } }), {
        status: 200,
      });
    };
    const config: TokenRiskConfigLike = {
      jupiterTokenRiskEnabled: false,
      goPlusApiKey: "app-key",
      goPlusApiSecret: "app-secret",
      goPlusTokenRiskEnabled: true,
    };
    const result = await consultTokenRisks([USDC_MINT], config, {
      fetchImpl: jupiterFetch,
      goPlusFetchImpl: goPlusFetch,
    });
    expect(jupiterCalls).toBe(0);
    expect(result.get(USDC_MINT)?.goPlusHardRisk).toBe("non-transferable (honeypot risk)");
    expect(result.get(USDC_MINT)?.isSus).toBe(false);
  });

  it("(14) a cycle-start prefetch batches the scan-set union into ONE request; per-pool consults then cost zero fetches", async () => {
    const counter: EchoCounter = { calls: 0, queries: [] };
    const fetchImpl = echoFetch(counter);
    // 30 pools × 2 legs = the rotating market universe's cold-cache shape.
    const poolLegs = Array.from({ length: 30 }, (_, i) => [`Mint${i}A`, `Mint${i}B`] as const);
    const union = poolLegs.flat();

    await prefetchTokenRisks(union, ENABLED, { fetchImpl });
    expect(counter.calls).toBe(1);

    // The sequential per-pool loop (the production consult shape) is now
    // pure cache hits: zero additional fetches, every leg served.
    for (const [tokenX, tokenY] of poolLegs) {
      const result = await consultTokenRisks([tokenX, tokenY], ENABLED, { fetchImpl });
      expect(result.get(tokenX)?.isVerified).toBe(true);
      expect(result.get(tokenY)?.isVerified).toBe(true);
    }
    expect(counter.calls).toBe(1);

    // And the warmed cache serves even when the network is down.
    const offline = await consultTokenRisks(poolLegs[0]!, ENABLED, { fetchImpl: failFetch() });
    expect(offline.get(poolLegs[0]![0])?.isVerified).toBe(true);
    expect(counter.calls).toBe(1);
  });

  it("(15) concurrent consults share ONE in-flight fetch per mint (no duplicate Jupiter slots)", async () => {
    const counter: EchoCounter = { calls: 0, queries: [] };
    const fetchImpl = echoFetch(counter, { delayMs: 20 });
    const mintA = "SharedMintA111111111111111111111111111111";
    const mintB = "SharedMintB111111111111111111111111111111";

    const [first, second, third] = await Promise.all([
      consultTokenRisks([mintA], ENABLED, { fetchImpl }),
      consultTokenRisks([mintA], ENABLED, { fetchImpl }),
      consultTokenRisks([mintA, mintB], ENABLED, { fetchImpl }),
    ]);

    expect(first.get(mintA)?.isVerified).toBe(true);
    expect(second.get(mintA)?.isVerified).toBe(true);
    expect(third.get(mintA)?.isVerified).toBe(true);
    expect(third.get(mintB)?.isVerified).toBe(true);
    // mintA fetched exactly once (first consult owns it, the other two
    // share); mintB once (third consult's own chunk).
    const requestsWithA = counter.queries.filter((q) => q.split(",").includes(mintA));
    expect(requestsWithA).toHaveLength(1);
    expect(counter.calls).toBe(2);
  });

  it("(16) waiters on a FAILED shared refresh fail open identically: stale isSus kept, verification downgraded, one fetch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();
      await consultTokenRisks([USDC_MINT], ENABLED, {
        fetchImpl: okFetch([{ address: USDC_MINT, isVerified: true, audit: { isSus: true } }]),
      });
      vi.setSystemTime(t0 + 31 * 60_000);

      let calls = 0;
      const countingFail: FetchLike = async () => {
        calls += 1;
        throw new Error("network down");
      };
      const [owner, waiter] = await Promise.all([
        consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: countingFail }),
        consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: countingFail }),
      ]);

      expect(calls).toBe(1);
      for (const result of [owner, waiter]) {
        expect(result.get(USDC_MINT)?.isSus).toBe(true);
        expect(result.get(USDC_MINT)?.isVerified).toBeNull();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("(17) a shared refresh that OMITS the mint drops the waiter's stale copy (revoked verification stops exempting)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();
      await consultTokenRisks([USDC_MINT], ENABLED, {
        fetchImpl: okFetch([{ address: USDC_MINT, isVerified: true }]),
      });
      vi.setSystemTime(t0 + 31 * 60_000);

      let calls = 0;
      const omitFetch: FetchLike = async () => {
        calls += 1;
        return new Response("[]", { status: 200 });
      };
      const [owner, waiter] = await Promise.all([
        consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: omitFetch }),
        consultTokenRisks([USDC_MINT], ENABLED, { fetchImpl: omitFetch }),
      ]);

      expect(calls).toBe(1);
      expect(owner.has(USDC_MINT)).toBe(false);
      expect(waiter.has(USDC_MINT)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("(18) prefetch is bounded: 250 cold mints cost exactly two 100-mint requests, never a burst", async () => {
    const counter: EchoCounter = { calls: 0, queries: [] };
    const mints = Array.from({ length: 250 }, (_, i) => `BoundMint${i}`);
    await prefetchTokenRisks(mints, ENABLED, { fetchImpl: echoFetch(counter) });

    expect(counter.calls).toBe(2);
    expect(counter.queries.map((q) => q.split(",").length)).toEqual([100, 100]);
    const fetched = counter.queries.flatMap((q) => q.split(","));
    expect(fetched).toContain("BoundMint0");
    expect(fetched).not.toContain("BoundMint249");
  });

  it("(19) prefetch with Jupiter disabled performs zero fetches and never throws", async () => {
    let calls = 0;
    const countingFetch: FetchLike = async () => {
      calls += 1;
      return new Response("[]", { status: 200 });
    };
    await prefetchTokenRisks(
      [USDC_MINT],
      { jupiterTokenRiskEnabled: false },
      {
        fetchImpl: countingFetch,
      },
    );
    expect(calls).toBe(0);
  });

  it("(20) BR24 prefetch warms Jupiter only — GoPlus stays lazy until the gate consult, then applies hard risk", async () => {
    const counter: EchoCounter = { calls: 0, queries: [] };
    const jupiterFetch = echoFetch(counter);
    let goPlusTokenCalls = 0;
    let goPlusSecurityCalls = 0;
    const goPlusFetch: FetchLike = async (input) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const url = String(input as unknown);
      if (url.includes("/api/v1/token")) {
        goPlusTokenCalls += 1;
        return new Response(JSON.stringify({ result: { access_token: "tok", expires_in: 3600 } }), {
          status: 200,
        });
      }
      goPlusSecurityCalls += 1;
      return new Response(
        JSON.stringify({ result: { [USDC_MINT]: { closable: { status: "1" } } } }),
        { status: 200 },
      );
    };
    const config: TokenRiskConfigLike = {
      ...ENABLED,
      goPlusApiKey: "app-key",
      goPlusApiSecret: "app-secret",
      goPlusTokenRiskEnabled: true,
      goPlusTokenRiskCacheTtlMin: 30,
    };

    await prefetchTokenRisks([USDC_MINT], config, {
      fetchImpl: jupiterFetch,
      goPlusFetchImpl: goPlusFetch,
    });
    expect(counter.calls).toBe(1);
    expect(goPlusTokenCalls).toBe(0);
    expect(goPlusSecurityCalls).toBe(0);

    // The gate consult reuses the prefetched Jupiter cache (zero extra
    // Jupiter fetch) and queries GoPlus lazily for the first time.
    const gateResult = await consultTokenRisks([USDC_MINT], config, {
      fetchImpl: failFetch(),
      goPlusFetchImpl: goPlusFetch,
    });
    expect(counter.calls).toBe(1);
    expect(goPlusTokenCalls).toBe(1);
    expect(goPlusSecurityCalls).toBe(1);
    expect(gateResult.get(USDC_MINT)?.isVerified).toBe(true);
    expect(gateResult.get(USDC_MINT)?.goPlusHardRisk).toBe(
      "closable program (assets can be eliminated)",
    );

    // Same 30-minute GoPlus cache: a second consult performs zero new calls.
    await consultTokenRisks([USDC_MINT], config, {
      fetchImpl: failFetch(),
      goPlusFetchImpl: goPlusFetch,
    });
    expect(counter.calls).toBe(1);
    expect(goPlusTokenCalls).toBe(1);
    expect(goPlusSecurityCalls).toBe(1);
  });

  it("(21) BR24 prefetch with Jupiter disabled performs zero Jupiter AND zero GoPlus fetches", async () => {
    let jupiterCalls = 0;
    let goPlusCalls = 0;
    const jupiterFetch: FetchLike = async () => {
      jupiterCalls += 1;
      return new Response("[]", { status: 200 });
    };
    const goPlusFetch: FetchLike = async () => {
      goPlusCalls += 1;
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    };
    await prefetchTokenRisks(
      [USDC_MINT],
      {
        jupiterTokenRiskEnabled: false,
        goPlusApiKey: "app-key",
        goPlusApiSecret: "app-secret",
        goPlusTokenRiskEnabled: true,
      },
      { fetchImpl: jupiterFetch, goPlusFetchImpl: goPlusFetch },
    );
    expect(jupiterCalls).toBe(0);
    expect(goPlusCalls).toBe(0);
  });
});
