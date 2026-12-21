/**
 * Blizz wallet-quality overlay: opt-in, advisory, fail-open filtering of the
 * copy-signal consumer's bounded (≤0.05) boost.
 *
 * Failure modes first: every transport/parse failure must reproduce the
 * legacy baseline byte-for-byte; only a KNOWN `do_not_copy` verdict may
 * remove a wallet (v1 signals count as ignored; v2 cap clamp / creator EXIT
 * hint / replay consumption are untouched); local EXIT decisions stay
 * byte-identical under every verdict.
 */
import { generateKeyPairSync } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import * as fc from "fast-check";
import {
  applyCopySignalBoost,
  applyCopySignalV2ToDecision,
  CopySignalLive,
} from "../engine/copy-trading-signals.js";
import {
  assessBlizzWallets,
  blizzBoostIncluded,
  fetchBlizzAssessBatch,
  isBlizzDisqualified,
  parseBlizzAssessResponse,
  resolveBlizzAssessPeriodDays,
  type BlizzAssessSettings,
  type BlizzVerdictCode,
} from "../engine/blizz-wallet-service.js";
import type { FetchLike } from "../engine/token-risk-service.js";
import {
  COPY_SIGNAL_V2_SCHEMA_VERSION,
  signCopySignalV2,
  type CopySignalV2Envelope,
  type CopySignalV2Payload,
} from "../engine/copy-signal-v2.js";
import { CopySignalService } from "../engine/services.js";
import { DbLive } from "../engine/db-service.js";
import { ConfigService, ConfigLive } from "../engine/config-service.js";
import { isEnvOnlyConfigKey, isSecretConfigKey } from "../engine/config/fields.js";
import { redactConfigValue } from "../engine/config-toml.js";
import { clearConfigWarnings } from "../engine/config-service.js";
import { defaultAppConfig } from "./helpers.js";
import type { CopySignalResult } from "../engine/contracts/market-and-external.js";
import type { AgentDecision } from "../engine/types.js";

const NOW = 1_800_000_000_000;
const POOL = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYsLVL9zYtAWWM";
const W1 = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const W2 = "11111111111111111111111111111111";
const BLIZZ_URL = "https://blizz.example.com/api/v1";
const FEED_ID = "blizz-test-feed";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ENABLED: BlizzAssessSettings = {
  blizzApiKey: "sk_test_blizz",
  blizzApiUrl: BLIZZ_URL,
  blizzWalletAssessEnabled: true,
  blizzWalletAssessPeriodDays: 14,
};

interface AssessRequestBody {
  readonly wallets: string[];
  readonly period: number;
}

function urlOf(input: string | URL | Request): string {
  return input instanceof Request ? input.url : input instanceof URL ? input.href : input;
}

/** Read the JSON assess body our own service sent (string body by construction). */
function readJsonAssessBody<T>(init: T): AssessRequestBody | null {
  // SAFETY: the fetch-init boundary established by the module under test carries a JSON string body.
  const body = (init as RequestInit | undefined)?.body;
  if (Object.prototype.toString.call(body) !== "[object String]") return null;
  try {
    // SAFETY: the preceding branch establishes the asserted string type before this operation.
    return JSON.parse(body as string) as AssessRequestBody;
  } catch {
    return null;
  }
}

function blizzBody(verdicts: Readonly<Record<string, string>>, period = 14) {
  return {
    period,
    cached: false,
    wallets: Object.entries(verdicts).map(([wallet, code]) => ({
      wallet,
      period,
      cached: false,
      verdict: { code, headline: "synthetic headline" },
      tier: "tier2",
      gates: [{ id: "record", title: "Record", status: "pass", reason: "ok" }],
      suggested_order: { side: "buy", ignored: true },
      metrics: { ignored: true },
      notes: ["ignored"],
    })),
  };
}

function jsonResponse<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// ─── Direct service: parsing + disqualification ─────────────────────────────

describe("blizz service parsing", () => {
  it("disqualifies only do_not_copy; every other verdict keeps the boost", () => {
    const codes: ReadonlyArray<BlizzVerdictCode | null | undefined> = [
      "copy_small",
      "copy_buys_set_stops",
      "watch",
      "no_data",
      null,
      undefined,
    ];
    for (const code of codes) {
      expect(isBlizzDisqualified(code), String(code)).toBe(false);
      expect(blizzBoostIncluded(true, code), String(code)).toBe(true);
      expect(blizzBoostIncluded(false, code), String(code)).toBe(false);
    }
    expect(isBlizzDisqualified("do_not_copy")).toBe(true);
    expect(blizzBoostIncluded(true, "do_not_copy")).toBe(false);
  });

  it("parses exact wallet matches and drops unrequested/mismatched entries", () => {
    const stranger = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYsLVL9zYtAWWM";
    const parsed = parseBlizzAssessResponse(
      blizzBody({ [W1]: "do_not_copy", [stranger]: "do_not_copy" }),
      [W1],
      14,
    );
    expect([...parsed.keys()]).toEqual([W1]);
    expect(parsed.get(W1)?.verdictCode).toBe("do_not_copy");
    expect(parsed.get(W1)?.tier).toBe("tier2");
    expect(parsed.get(W1)?.gates).toEqual([
      { id: "record", title: "Record", status: "pass", reason: "ok" },
    ]);
  });

  it("period mismatch (top-level or per-entry) stays unknown", () => {
    expect(parseBlizzAssessResponse(blizzBody({ [W1]: "do_not_copy" }, 30), [W1], 14).size).toBe(0);
    const body = blizzBody({ [W1]: "do_not_copy" }, 14);
    body.wallets[0]!.period = 7;
    expect(parseBlizzAssessResponse(body, [W1], 14).size).toBe(0);
  });

  it("unknown verdict strings and missing verdicts parse to a null code (fail-open)", () => {
    const body = blizzBody({ [W1]: "totally_new_verdict" });
    expect(parseBlizzAssessResponse(body, [W1], 14).get(W1)?.verdictCode).toBeNull();
    const noVerdict = { period: 14, wallets: [{ wallet: W1, period: 14, tier: null }] };
    const parsed = parseBlizzAssessResponse(noVerdict, [W1], 14).get(W1);
    expect(parsed?.verdictCode).toBeNull();
    expect(parsed?.tier).toBeNull();
  });

  it("malformed bodies parse to an empty (all-unknown) map and never throw", () => {
    for (const raw of [
      null,
      undefined,
      42,
      "nope",
      [],
      { wallets: "nope" },
      { wallets: [null, 7, "x"] },
    ]) {
      expect(() => parseBlizzAssessResponse(raw, [W1], 14)).not.toThrow();
      expect(parseBlizzAssessResponse(raw, [W1], 14).size).toBe(0);
    }
  });

  it("fuzz: arbitrary JSON never throws; keys stay within the requested set with valid codes", async () => {
    const requested = [W1, W2];
    const validCodes: ReadonlySet<string> = new Set([
      "copy_small",
      "copy_buys_set_stops",
      "watch",
      "do_not_copy",
      "no_data",
    ]);
    await fc.assert(
      fc.property(fc.jsonValue(), (raw) => {
        const parsed = parseBlizzAssessResponse(raw, requested, 14);
        for (const [wallet, assessment] of parsed) {
          expect(requested).toContain(wallet);
          expect(assessment.period).toBe(14);
          if (assessment.verdictCode !== null)
            expect(validCodes.has(assessment.verdictCode)).toBe(true);
          expect(isBlizzDisqualified(assessment.verdictCode)).toBe(
            assessment.verdictCode === "do_not_copy",
          );
        }
      }),
      { numRuns: 500 },
    );
  });

  it("resolves invalid periods to 14 and valid periods exactly", () => {
    expect(resolveBlizzAssessPeriodDays(7)).toBe(7);
    expect(resolveBlizzAssessPeriodDays("30")).toBe(30);
    expect(resolveBlizzAssessPeriodDays(99)).toBe(14);
    expect(resolveBlizzAssessPeriodDays("abc")).toBe(14);
    expect(resolveBlizzAssessPeriodDays(undefined)).toBe(14);
  });
});

// ─── Direct service: fetch behaviour ────────────────────────────────────────

interface RecordedCall {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: AssessRequestBody | null;
}

function recordingFetch(
  handler: (call: RecordedCall, index: number) => Response | Promise<Response>,
) {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const headers: Record<string, string> = {};
    const rawHeaders = init?.headers;
    if (rawHeaders instanceof Headers) {
      for (const [key, value] of rawHeaders.entries()) headers[key] = value;
    } else if (Array.isArray(rawHeaders)) {
      for (const [key, value] of rawHeaders) headers[key] = value;
    } else if (rawHeaders) {
      Object.assign(headers, rawHeaders);
    }
    const call = { url: urlOf(input), headers, body: readJsonAssessBody(init) };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetchImpl, calls };
}

describe("blizz service fetch", () => {
  it("batches 25 wallets as sequential 10/10/5 requests and dedupes input", async () => {
    const wallets = Array.from({ length: 25 }, (_, i) => `Wallet${i}11111111111111111111111`);
    const { fetchImpl, calls } = recordingFetch((call) => {
      const batchWallets = call.body?.wallets ?? [];
      const verdicts = Object.fromEntries(batchWallets.map((w) => [w, "watch"]));
      return jsonResponse(blizzBody(verdicts));
    });
    const result = await assessBlizzWallets([...wallets, wallets[0]!], ENABLED, fetchImpl);
    expect(calls.map((c) => c.body?.wallets.length)).toEqual([10, 10, 5]);
    expect(result.size).toBe(25);
    expect(calls[0]?.url).toBe(`${BLIZZ_URL}/wallets/assess`);
    expect(calls[0]?.body?.period).toBe(14);
  });

  it("sends the bearer key over HTTPS and loopback HTTP, never over remote HTTP", async () => {
    const https = recordingFetch(() => jsonResponse(blizzBody({ [W1]: "watch" })));
    await assessBlizzWallets([W1], ENABLED, https.fetchImpl);
    expect(https.calls[0]?.headers.authorization).toBe("Bearer sk_test_blizz");

    const loopback = recordingFetch(() => jsonResponse(blizzBody({ [W1]: "watch" })));
    await assessBlizzWallets(
      [W1],
      { ...ENABLED, blizzApiUrl: "http://127.0.0.1:18777/api/v1" },
      loopback.fetchImpl,
    );
    expect(loopback.calls[0]?.headers.authorization).toBe("Bearer sk_test_blizz");

    const remote = recordingFetch(() => jsonResponse(blizzBody({ [W1]: "do_not_copy" })));
    const result = await assessBlizzWallets(
      [W1],
      { ...ENABLED, blizzApiUrl: "http://blizz.example.com/api/v1" },
      remote.fetchImpl,
    );
    expect(remote.calls).toHaveLength(0);
    expect(result.size).toBe(0);
  });

  it("makes zero HTTP calls when disabled, keyless, or given no wallets", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse(blizzBody({})));
    await assessBlizzWallets([W1], { ...ENABLED, blizzWalletAssessEnabled: false }, fetchImpl);
    await assessBlizzWallets([W1], { ...ENABLED, blizzApiKey: "" }, fetchImpl);
    await assessBlizzWallets([], ENABLED, fetchImpl);
    expect(calls).toHaveLength(0);
  });

  it("transport matrix fails open to an empty map and never throws", async () => {
    const cases: ReadonlyArray<{ name: string; fetchImpl: FetchLike }> = [
      {
        name: "throw",
        fetchImpl: async () => {
          throw new Error("socket hangup");
        },
      },
      {
        name: "timeout abort",
        fetchImpl: async (_input, init) => {
          expect(init?.signal).toBeDefined();
          throw new DOMException("The operation was aborted", "TimeoutError");
        },
      },
      ...[401, 403, 429, 503, 500].map((status) => ({
        name: `http ${status}`,
        fetchImpl: async () =>
          jsonResponse({ error: "boom", error_description: "nope", request_id: "req_1" }, status),
      })),
      {
        name: "malformed json body",
        fetchImpl: async () => new Response("<html>not json</html>", { status: 200 }),
      },
      {
        name: "non-object body",
        fetchImpl: async () => jsonResponse([1, 2, 3]),
      },
      {
        name: "wallets not an array",
        fetchImpl: async () => jsonResponse({ period: 14, wallets: 42 }),
      },
    ];
    for (const testCase of cases) {
      await expect(
        assessBlizzWallets([W1], ENABLED, testCase.fetchImpl),
        testCase.name,
      ).resolves.toEqual(new Map());
    }
  });

  it("batch fetch surfaces bounded status/error/request_id without the key", async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse(
        { error: "forbidden", error_description: "bad key", request_id: "req_403" },
        403,
      ),
    );
    const outcome = await fetchBlizzAssessBatch([W1], ENABLED, fetchImpl);
    expect(outcome.httpStatus).toBe(403);
    expect(outcome.error).toBe("forbidden");
    expect(outcome.requestId).toBe("req_403");
    expect(JSON.stringify(outcome)).not.toContain("sk_test_blizz");

    const missing = await fetchBlizzAssessBatch([W1], { ...ENABLED, blizzApiKey: "" }, fetchImpl);
    expect(missing.error).toBe("missing_api_key");
    expect(missing.httpStatus).toBeNull();
  });

  it("scrubs the configured key out of server-echoed error text", async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse(
        {
          error: "echo Bearer sk_test_blizz",
          error_description: "your Authorization: Bearer sk_test_blizz was rejected",
          request_id: "req_echo",
        },
        403,
      ),
    );
    const outcome = await fetchBlizzAssessBatch([W1], ENABLED, fetchImpl);
    expect(outcome.httpStatus).toBe(403);
    expect(JSON.stringify(outcome)).not.toContain("sk_test_blizz");
    expect(outcome.errorDescription).toContain("***");
    expect(outcome.error).not.toContain("sk_test_blizz");
  });
});

// ─── Consumer integration through CopySignalLive ────────────────────────────

type BlizzHandler = (wallets: string[], period: number) => Response | Promise<Response>;

interface ConsumerRun {
  readonly results: CopySignalResult[];
  readonly blizzCalls: () => number;
  readonly blizzBodies: () => AssessRequestBody[];
  readonly config: ReturnType<typeof defaultAppConfig>;
}

async function runConsumer<T>(
  feedPayload: T,
  blizzHandler: BlizzHandler,
  calls: ReadonlyArray<{ pool: string; now: number }>,
  configOverrides: Parameters<typeof defaultAppConfig>[0] = {},
  mutateConfig?: (config: ReturnType<typeof defaultAppConfig>) => void,
): Promise<ConsumerRun> {
  const blizzBodies: AssessRequestBody[] = [];
  const fetchMock = vi.fn(async (...args: Parameters<typeof fetch>) => {
    const url = urlOf(args[0]);
    if (url.includes("/wallets/assess")) {
      const body = readJsonAssessBody(args[1]) ?? { wallets: [], period: 14 };
      blizzBodies.push(body);
      return blizzHandler(body.wallets, body.period);
    }
    return jsonResponse(feedPayload);
  });
  vi.stubGlobal("fetch", fetchMock);
  const config = defaultAppConfig({
    copySignalsEnabled: true,
    copySignalsEndpoint: "https://feed.example.com/signals",
    copySignalsToken: "feed-token",
    copySignalWallets: [W1, W2],
    copySignalsStaleMs: 3_600_000,
    copySignalsMaxBoost: 0.05,
    blizzApiKey: "sk_test_blizz",
    blizzApiUrl: BLIZZ_URL,
    blizzWalletAssessEnabled: true,
    blizzWalletAssessPeriodDays: 14,
    ...configOverrides,
  });
  mutateConfig?.(config);
  const deps = Layer.merge(Layer.succeed(ConfigService, config), DbLive(":memory:"));
  const results = await Effect.runPromise(
    Effect.gen(function* () {
      const signals = yield* CopySignalService;
      const out: CopySignalResult[] = [];
      for (const call of calls) out.push(yield* signals.getBoost(call.pool, call.now));
      return out;
    }).pipe(Effect.provide(Layer.provide(CopySignalLive, deps))),
  );
  return {
    results,
    blizzCalls: () => blizzBodies.length,
    blizzBodies: () => blizzBodies,
    config,
  };
}

function v1Payload(wallets: ReadonlyArray<string>) {
  return {
    signals: wallets.map((wallet) => ({
      wallet,
      poolAddress: POOL,
      action: "ENTER",
      confidence: 0.9,
      observedAt: NOW - 1_000,
    })),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  clearConfigWarnings();
});

describe("copy consumer blizz filtering (v1)", () => {
  it("do_not_copy filters the v1 boost, counts it ignored, and lists the wallet; a second wallet still boosts", async () => {
    const { results, blizzCalls } = await runConsumer(
      v1Payload([W1, W2]),
      (wallets) =>
        jsonResponse(
          blizzBody(
            Object.fromEntries(wallets.map((w) => [w, w === W1 ? "do_not_copy" : "copy_small"])),
          ),
        ),
      [{ pool: POOL, now: NOW }],
    );
    const result = results[0]!;
    expect(blizzCalls()).toBe(1);
    expect(result.boost).toBe(0.05);
    expect(result.wallets).toEqual([W2]);
    expect(result.ignored).toBe(1);
    expect(result.blizzDisqualifiedWallets).toEqual([W1]);
  });

  it("a sole do_not_copy contributor removes the boost entirely", async () => {
    const { results } = await runConsumer(
      v1Payload([W1]),
      () => jsonResponse(blizzBody({ [W1]: "do_not_copy" })),
      [{ pool: POOL, now: NOW }],
    );
    expect(results[0]).toEqual({
      boost: 0,
      wallets: [],
      ignored: 1,
      blizzDisqualifiedWallets: [W1],
    });
  });

  it("watch/no_data/unknown/missing/period-mismatch verdicts reproduce the disabled baseline exactly", async () => {
    const scenarios: ReadonlyArray<{ name: string; handler: BlizzHandler }> = [
      { name: "copy_small", handler: () => jsonResponse(blizzBody({ [W1]: "copy_small" })) },
      {
        name: "copy_buys_set_stops",
        handler: () => jsonResponse(blizzBody({ [W1]: "copy_buys_set_stops" })),
      },
      { name: "watch", handler: () => jsonResponse(blizzBody({ [W1]: "watch" })) },
      { name: "no_data", handler: () => jsonResponse(blizzBody({ [W1]: "no_data" })) },
      {
        name: "unknown verdict string",
        handler: () => jsonResponse(blizzBody({ [W1]: "brand_new_verdict" })),
      },
      { name: "missing entry", handler: () => jsonResponse(blizzBody({})) },
      {
        name: "period mismatch",
        handler: () => jsonResponse(blizzBody({ [W1]: "do_not_copy" }, 7)),
      },
    ];
    for (const scenario of scenarios) {
      const { results } = await runConsumer(v1Payload([W1]), scenario.handler, [
        { pool: POOL, now: NOW },
      ]);
      expect(results[0], scenario.name).toEqual({ boost: 0.05, wallets: [W1], ignored: 0 });
    }
  });

  it("transport failures reproduce the baseline and negative-cache for 60s with zero refetches", async () => {
    const handlers: ReadonlyArray<{ name: string; handler: BlizzHandler }> = [
      {
        name: "throw",
        handler: async () => {
          throw new Error("network down");
        },
      },
      ...[401, 403, 429, 503, 500].map((status) => ({
        name: `http ${status}`,
        handler: () => jsonResponse({ error: "boom", request_id: "r" }, status),
      })),
      {
        name: "malformed body",
        handler: () => new Response("not json", { status: 200 }),
      },
    ];
    for (const scenario of handlers) {
      const { results, blizzCalls } = await runConsumer(v1Payload([W1]), scenario.handler, [
        { pool: POOL, now: NOW },
        { pool: POOL, now: NOW + 30_000 },
        { pool: POOL, now: NOW + 61_000 },
      ]);
      for (const result of results) {
        expect(result, scenario.name).toEqual({ boost: 0.05, wallets: [W1], ignored: 0 });
      }
      // One failed fetch, silence inside the 60s backoff, one retry after it.
      expect(blizzCalls(), scenario.name).toBe(2);
    }
  });

  it("zero-usable 200 responses back off 60s like transport failures, not the 15min TTL", async () => {
    const handlers: ReadonlyArray<{ name: string; handler: BlizzHandler }> = [
      {
        name: "wallets not an array",
        handler: () => jsonResponse({ period: 14, wallets: "nope" }),
      },
      {
        name: "empty wallets array",
        handler: () => jsonResponse({ period: 14, wallets: [] }),
      },
      {
        name: "top-level period mismatch",
        handler: () => jsonResponse(blizzBody({ [W1]: "do_not_copy" }, 7)),
      },
    ];
    for (const scenario of handlers) {
      const { results, blizzCalls } = await runConsumer(v1Payload([W1]), scenario.handler, [
        { pool: POOL, now: NOW },
        { pool: POOL, now: NOW + 30_000 },
        { pool: POOL, now: NOW + 61_000 },
      ]);
      for (const result of results) {
        expect(result, scenario.name).toEqual({ boost: 0.05, wallets: [W1], ignored: 0 });
      }
      // Failed fetch, silence inside the 60s backoff, one retry after it —
      // the zero-usable 200 must NOT sit in cache for 15 minutes.
      expect(blizzCalls(), scenario.name).toBe(2);
    }
  });

  it("partial 200 assessing one wallet caches 15min; the missing wallet stays unknown (fail-open)", async () => {
    const { results, blizzCalls } = await runConsumer(
      v1Payload([W1, W2]),
      // Only W2 is assessed (do_not_copy); W1 is omitted from the response.
      () => jsonResponse(blizzBody({ [W2]: "do_not_copy" })),
      [
        { pool: POOL, now: NOW },
        { pool: POOL, now: NOW + 14 * 60_000 },
      ],
    );
    expect(blizzCalls()).toBe(1);
    for (const result of results) {
      expect(result.boost).toBe(0.05);
      expect(result.wallets).toEqual([W1]);
      expect(result.ignored).toBe(1);
      expect(result.blizzDisqualifiedWallets).toEqual([W2]);
    }
  });

  it("caches successful assessments for 15 minutes and busts on period change", async () => {
    const config = defaultAppConfig({
      copySignalsEnabled: true,
      copySignalsEndpoint: "https://feed.example.com/signals",
      copySignalsToken: "feed-token",
      copySignalWallets: [W1],
      copySignalsStaleMs: 3_600_000,
      copySignalsMaxBoost: 0.05,
      blizzApiKey: "sk_test_blizz",
      blizzApiUrl: BLIZZ_URL,
      blizzWalletAssessEnabled: true,
      blizzWalletAssessPeriodDays: 14,
    });
    const blizzBodies: AssessRequestBody[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (...args: Parameters<typeof fetch>) => {
        const url = urlOf(args[0]);
        if (url.includes("/wallets/assess")) {
          const body = readJsonAssessBody(args[1]) ?? { wallets: [], period: 14 };
          blizzBodies.push(body);
          return jsonResponse(blizzBody({ [W1]: "watch" }, body.period));
        }
        return jsonResponse(v1Payload([W1]));
      }),
    );
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        const signals = yield* CopySignalService;
        const out: CopySignalResult[] = [];
        out.push(yield* signals.getBoost(POOL, NOW));
        out.push(yield* signals.getBoost(POOL, NOW + 14 * 60_000));
        expect(blizzBodies).toHaveLength(1);
        out.push(yield* signals.getBoost(POOL, NOW + 16 * 60_000));
        expect(blizzBodies).toHaveLength(2);
        Object.assign(config, { blizzWalletAssessPeriodDays: 30 });
        out.push(yield* signals.getBoost(POOL, NOW + 17 * 60_000));
        expect(blizzBodies).toHaveLength(3);
        expect(blizzBodies[2]?.period).toBe(30);
        return out;
      }).pipe(Effect.provide(Layer.provide(CopySignalLive, Layer.succeed(ConfigService, config)))),
    );
    for (const result of results) expect(result.boost).toBe(0.05);
  });

  it("disabled overlay, missing key, and remote-HTTP URL make zero Blizz calls", async () => {
    const configs: ReadonlyArray<{
      name: string;
      overrides: Parameters<typeof defaultAppConfig>[0];
    }> = [
      { name: "disabled", overrides: { blizzWalletAssessEnabled: false } },
      { name: "no key", overrides: { blizzApiKey: "" } },
      { name: "remote http", overrides: { blizzApiUrl: "http://blizz.example.com/api/v1" } },
    ];
    for (const scenario of configs) {
      const { results, blizzCalls } = await runConsumer(
        v1Payload([W1]),
        () => jsonResponse(blizzBody({ [W1]: "do_not_copy" })),
        [{ pool: POOL, now: NOW }],
        scenario.overrides,
      );
      expect(blizzCalls(), scenario.name).toBe(0);
      expect(results[0], scenario.name).toEqual({ boost: 0.05, wallets: [W1], ignored: 0 });
    }
  });

  it("makes no Blizz fetch on feed failure or when no wallet contributes", async () => {
    const failing = await runConsumer(
      v1Payload([W1]),
      () => jsonResponse(blizzBody({ [W1]: "do_not_copy" })),
      [{ pool: POOL, now: NOW }],
      {},
    );
    expect(failing.blizzCalls()).toBe(1); // feed succeeded here; sanity anchor

    const blizzBodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (...args: Parameters<typeof fetch>) => {
        const url = urlOf(args[0]);
        if (url.includes("/wallets/assess")) {
          blizzBodies.push(url);
          return jsonResponse(blizzBody({ [W1]: "do_not_copy" }));
        }
        return new Response("down", { status: 503 });
      }),
    );
    const config = defaultAppConfig({
      copySignalsEnabled: true,
      copySignalsEndpoint: "https://feed.example.com/signals",
      copySignalsToken: "feed-token",
      copySignalWallets: [W1],
      blizzApiKey: "sk_test_blizz",
      blizzApiUrl: BLIZZ_URL,
      blizzWalletAssessEnabled: true,
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const signals = yield* CopySignalService;
        return yield* signals.getBoost(POOL, NOW);
      }).pipe(Effect.provide(Layer.provide(CopySignalLive, Layer.succeed(ConfigService, config)))),
    );
    expect(result.boost).toBe(0);
    expect(blizzBodies).toHaveLength(0);
  });

  it("leaves local EXIT decisions byte-identical under every verdict", async () => {
    const exitDecision: AgentDecision = {
      action: "EXIT",
      poolAddress: POOL,
      confidence: 0.9,
      reasoning: "local exit",
    };
    for (const code of ["do_not_copy", "copy_small", "watch", "no_data", "unknown_x"]) {
      const { results } = await runConsumer(
        v1Payload([W1]),
        () => jsonResponse(blizzBody({ [W1]: code })),
        [{ pool: POOL, now: NOW }],
      );
      const result = results[0]!;
      expect(applyCopySignalBoost(exitDecision, result), code).toEqual(exitDecision);
      expect(applyCopySignalV2ToDecision(exitDecision, result), code).toBe(exitDecision);
    }
  });
});

// ─── Consumer integration: v2 creator filtering keeps cap/hint/replay ───────

function makeKeys() {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey,
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function signedEnvelope(
  privateKey: ReturnType<typeof makeKeys>["privateKey"],
  overrides: Partial<CopySignalV2Payload> = {},
): CopySignalV2Envelope {
  const payload: CopySignalV2Payload = {
    schemaVersion: COPY_SIGNAL_V2_SCHEMA_VERSION,
    feedId: FEED_ID,
    seq: 1,
    creatorHandle: "@alice",
    creatorWallet: W1,
    poolAddress: POOL,
    action: "ENTER",
    confidence: 0.8,
    observedAt: NOW - 1_000,
    expiresAt: NOW + 600_000,
    ...overrides,
  };
  return signCopySignalV2(payload, privateKey);
}

describe("copy consumer blizz filtering (v2)", () => {
  it("do_not_copy creator loses the boost but keeps the ENTER cap clamp and replay consumption", async () => {
    const keys = makeKeys();
    const envelope = signedEnvelope(keys.privateKey, { weight: 0.5 });
    const { results, blizzCalls } = await runConsumer(
      { signals: [], v2Signals: [envelope] },
      () => jsonResponse(blizzBody({ [W1]: "do_not_copy" })),
      [
        { pool: POOL, now: NOW },
        { pool: POOL, now: NOW + 61_000 },
      ],
      {
        copySignalWallets: [W1],
        copySignalsStaleMs: 60_000,
        copySignalsV2Pubkeys: [keys.publicKeyPem],
        copySignalsV2FeedId: FEED_ID,
      },
    );
    const first = results[0]!;
    expect(first.v2?.action).toBe("ENTER");
    expect(first.v2?.effectiveCapUsd).toBe(250);
    expect(first.boost).toBe(0);
    expect(first.wallets).toEqual([]);
    expect(first.blizzDisqualifiedWallets).toEqual([W1]);

    const decision: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.7,
      reasoning: "base",
      positionSizeUsd: 400,
    };
    expect(applyCopySignalV2ToDecision(decision, first).positionSizeUsd).toBe(250);

    // Replay consumption is untouched by the overlay: the refetch rejects
    // the same seq as a replay, exactly as without Blizz.
    expect(results[1]?.v2?.rejectionCode).toBe("replay_or_out_of_order");
    expect(blizzCalls()).toBe(1);
  });

  it("do_not_copy creator EXIT keeps the hint and local EXIT sovereignty", async () => {
    const keys = makeKeys();
    const envelope = signedEnvelope(keys.privateKey, { action: "EXIT", confidence: 0.05 });
    const { results } = await runConsumer(
      { signals: [], v2Signals: [envelope] },
      () => jsonResponse(blizzBody({ [W1]: "do_not_copy" })),
      [{ pool: POOL, now: NOW }],
      {
        copySignalWallets: [W1],
        copySignalsV2Pubkeys: [keys.publicKeyPem],
        copySignalsV2FeedId: FEED_ID,
      },
    );
    const result = results[0]!;
    expect(result.v2?.creatorExitHint).toBe(true);
    expect(result.v2?.action).toBe("EXIT");
    const localExit: AgentDecision = {
      action: "EXIT",
      poolAddress: POOL,
      confidence: 0.9,
      reasoning: "local exit",
    };
    expect(applyCopySignalV2ToDecision(localExit, result)).toBe(localExit);
    const localEnter: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.7,
      reasoning: "base",
      positionSizeUsd: 300,
    };
    const hinted = applyCopySignalV2ToDecision(localEnter, result);
    expect(hinted.reasoning).toContain("creator EXIT hint");
    expect(hinted.positionSizeUsd).toBe(300);
  });
});

// ─── Config ─────────────────────────────────────────────────────────────────

async function loadLiveConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

describe("blizz config", () => {
  it("classifies BLIZZ_API_KEY secret/env-only and BLIZZ_API_URL env-only, with redaction", () => {
    expect(isSecretConfigKey("BLIZZ_API_KEY")).toBe(true);
    expect(isEnvOnlyConfigKey("BLIZZ_API_KEY")).toBe(true);
    expect(isEnvOnlyConfigKey("BLIZZ_API_URL")).toBe(true);
    expect(redactConfigValue("BLIZZ_API_KEY", "sk_secret_value")).toBe("***");
  });

  it("loads defaults and normalizes overrides through the layered config", async () => {
    vi.stubEnv("BLIZZ_API_KEY", undefined);
    vi.stubEnv("BLIZZ_API_URL", undefined);
    vi.stubEnv("BLIZZ_WALLET_ASSESS_ENABLED", undefined);
    vi.stubEnv("BLIZZ_WALLET_ASSESS_PERIOD_DAYS", undefined);
    const defaults = await loadLiveConfig();
    expect(defaults.blizzApiKey).toBe("");
    expect(defaults.blizzApiUrl).toBe("https://blizz.id/api/v1");
    expect(defaults.blizzWalletAssessEnabled).toBe(false);
    expect(defaults.blizzWalletAssessPeriodDays).toBe(14);

    vi.stubEnv("BLIZZ_WALLET_ASSESS_ENABLED", "true");
    vi.stubEnv("BLIZZ_WALLET_ASSESS_PERIOD_DAYS", "30");
    vi.stubEnv("BLIZZ_API_URL", "http://127.0.0.1:9999/api/v1/");
    const tuned = await loadLiveConfig();
    expect(tuned.blizzWalletAssessEnabled).toBe(true);
    expect(tuned.blizzWalletAssessPeriodDays).toBe(30);
    expect(tuned.blizzApiUrl).toBe("http://127.0.0.1:9999/api/v1");

    vi.stubEnv("BLIZZ_WALLET_ASSESS_PERIOD_DAYS", "99");
    expect((await loadLiveConfig()).blizzWalletAssessPeriodDays).toBe(14);
    vi.stubEnv("BLIZZ_WALLET_ASSESS_PERIOD_DAYS", "abc");
    expect((await loadLiveConfig()).blizzWalletAssessPeriodDays).toBe(14);
  });
});

// ─── CLI E2E against a loopback stub ────────────────────────────────────────

interface StubRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: AssessRequestBody | null;
}

interface CliGateView {
  readonly id: string;
  readonly title: string | null;
  readonly status: string;
  readonly reason: string | null;
}

interface CliWalletEntry {
  readonly wallet: string;
  readonly verdict: string | null;
  readonly tier: string | null;
  readonly headline: string | null;
  readonly period: number | null;
  readonly disqualified: boolean;
  readonly gates: CliGateView[];
}

interface CliAssessEnvelope {
  readonly ok: boolean;
  readonly period: number;
  readonly missing: string[];
  readonly wallets: CliWalletEntry[];
}

interface CliErrorEnvelope {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly status?: number;
  readonly requestId?: string;
}

async function startBlizzStub(
  handler: (body: AssessRequestBody) => { status: number; body: unknown },
): Promise<{ baseUrl: string; requests: StubRequest[]; close: () => Promise<void> }> {
  const requests: StubRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      let body: AssessRequestBody | null = null;
      try {
        // SAFETY: the stub only accepts bodies this test's CLI sent; a parse failure leaves body null.
        body = JSON.parse(raw) as AssessRequestBody;
      } catch {
        body = null;
      }
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body,
      });
      const out = body ? handler(body) : { status: 400, body: { error: "bad_body" } };
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: listen() bound a TCP port on 127.0.0.1 above, so address() is an AddressInfo.
  const { port } = server.address() as { readonly port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function runCli(
  args: ReadonlyArray<string>,
  env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "bun",
      ["cli/index.ts", ...args],
      {
        cwd: REPO_ROOT,
        timeout: 120_000,
        env: { ...process.env, ...env },
      },
      (error, stdout, stderr) => {
        if (error !== null && error.code === undefined) {
          reject(new Error(`cli spawn failed: ${error.message}\n${stderr}`));
          return;
        }
        resolve({
          code: error === null ? 0 : Number(error.code),
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });
}

describe("prism blizz assess CLI (loopback stub E2E)", () => {
  it("prints one JSON envelope, sends the key to loopback, and writes a repeatable artifact", async () => {
    const stub = await startBlizzStub((body) => ({
      status: 200,
      body: blizzBody(
        Object.fromEntries(body.wallets.map((w, i) => [w, i === 0 ? "do_not_copy" : "copy_small"])),
        body.period,
      ),
    }));
    const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-blizz-cli-"));
    try {
      const run = await runCli(["blizz", "assess", W1, W2, "--json"], {
        BLIZZ_API_KEY: "sk_test_blizz",
        BLIZZ_API_URL: stub.baseUrl,
      });
      expect(run.code, run.stderr).toBe(0);
      expect(stub.requests).toHaveLength(1);
      expect(stub.requests[0]?.method).toBe("POST");
      expect(stub.requests[0]?.url).toBe("/wallets/assess");
      expect(stub.requests[0]?.authorization).toBe("Bearer sk_test_blizz");
      // SAFETY: the CLI success envelope shape is pinned by interface above and asserted field-by-field below.
      const envelope = JSON.parse(run.stdout) as CliAssessEnvelope;
      const artifact = path.join(artifactDir, "blizz-assess.json");
      fs.writeFileSync(artifact, `${JSON.stringify(envelope, null, 2)}\n`);
      expect(JSON.parse(fs.readFileSync(artifact, "utf8"))).toEqual(envelope);
      expect(envelope.ok).toBe(true);
      expect(envelope.period).toBe(14);
      const wallets = envelope.wallets;
      expect(wallets[0]).toMatchObject({ wallet: W1, verdict: "do_not_copy", disqualified: true });
      expect(wallets[1]).toMatchObject({ wallet: W2, verdict: "copy_small", disqualified: false });
      expect(run.stdout).not.toContain("sk_test_blizz");
    } finally {
      await stub.close();
      fs.rmSync(artifactDir, { recursive: true, force: true });
    }
  }, 180_000);

  it("missing key exits 1 with a structured JSON error and zero HTTP calls", async () => {
    const stub = await startBlizzStub(() => ({ status: 200, body: blizzBody({}) }));
    try {
      const run = await runCli(["blizz", "assess", W1, "--json"], {
        BLIZZ_API_KEY: "",
        BLIZZ_API_URL: stub.baseUrl,
      });
      expect(run.code).toBe(1);
      expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, code: "missing_api_key" });
      expect(stub.requests).toHaveLength(0);
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("403 from the stub exits 1 as access_denied with the bounded request id", async () => {
    const stub = await startBlizzStub(() => ({
      status: 403,
      body: { error: "forbidden", error_description: "bad key scope", request_id: "req_cli_403" },
    }));
    try {
      const run = await runCli(["blizz", "assess", W1, "--json"], {
        BLIZZ_API_KEY: "sk_test_blizz",
        BLIZZ_API_URL: stub.baseUrl,
      });
      expect(run.code).toBe(1);
      // SAFETY: the CLI error envelope shape is pinned by interface above and asserted field-by-field below.
      const envelope = JSON.parse(run.stdout) as CliErrorEnvelope;
      expect(envelope).toMatchObject({ ok: false, code: "access_denied", status: 403 });
      expect(envelope.requestId).toBe("req_cli_403");
      expect(run.stdout).not.toContain("sk_test_blizz");
      expect(stub.requests[0]?.authorization).toBe("Bearer sk_test_blizz");
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("bad wallet and bad period exit 1 with structured JSON errors", async () => {
    const badWallet = await runCli(["blizz", "assess", "not-a-wallet", "--json"], {
      BLIZZ_API_KEY: "sk_test_blizz",
      BLIZZ_API_URL: "http://127.0.0.1:9",
    });
    expect(badWallet.code).toBe(1);
    expect(JSON.parse(badWallet.stdout)).toMatchObject({ ok: false, code: "invalid_wallet" });

    const badPeriod = await runCli(["blizz", "assess", W1, "--period", "99", "--json"], {
      BLIZZ_API_KEY: "sk_test_blizz",
      BLIZZ_API_URL: "http://127.0.0.1:9",
    });
    expect(badPeriod.code).toBe(1);
    expect(JSON.parse(badPeriod.stdout)).toMatchObject({ ok: false, code: "invalid_period" });
  }, 180_000);

  it("refuses a remote cleartext HTTP URL locally before any network call", async () => {
    const run = await runCli(["blizz", "assess", W1, "--json"], {
      BLIZZ_API_KEY: "sk_test_blizz",
      BLIZZ_API_URL: "http://blizz.example.com/api/v1",
    });
    expect(run.code).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({ ok: false, code: "insecure_blizz_url" });
    expect(run.stdout).not.toContain("sk_test_blizz");
  }, 180_000);

  it("reports wallets omitted from a valid 200 as missing (JSON + human), still exiting 0", async () => {
    const stub = await startBlizzStub((body) => ({
      status: 200,
      body: blizzBody({ [body.wallets[0]!]: "copy_small" }, body.period),
    }));
    try {
      const jsonRun = await runCli(["blizz", "assess", W1, W2, "--json"], {
        BLIZZ_API_KEY: "sk_test_blizz",
        BLIZZ_API_URL: stub.baseUrl,
      });
      expect(jsonRun.code, jsonRun.stderr).toBe(0);
      // SAFETY: the CLI success envelope shape is pinned by interface above and asserted field-by-field below.
      const envelope = JSON.parse(jsonRun.stdout) as CliAssessEnvelope;
      expect(envelope.missing).toEqual([W2]);
      const wallets = envelope.wallets;
      expect(wallets[0]).toMatchObject({ wallet: W1, verdict: "copy_small" });
      expect(wallets[1]).toMatchObject({ wallet: W2, verdict: null, disqualified: false });

      const humanRun = await runCli(["blizz", "assess", W1, W2], {
        BLIZZ_API_KEY: "sk_test_blizz",
        BLIZZ_API_URL: stub.baseUrl,
      });
      expect(humanRun.code, humanRun.stderr).toBe(0);
      expect(humanRun.stdout).toContain("missing from the Blizz response");
      expect(humanRun.stdout).toContain(W2);
    } finally {
      await stub.close();
    }
  }, 180_000);

  it("never echoes the API key when a 403 body repeats it back", async () => {
    const stub = await startBlizzStub(() => ({
      status: 403,
      body: {
        error: "forbidden",
        error_description: "rejected Authorization: Bearer sk_test_blizz",
        request_id: "req_echo_cli",
      },
    }));
    try {
      const run = await runCli(["blizz", "assess", W1, "--json"], {
        BLIZZ_API_KEY: "sk_test_blizz",
        BLIZZ_API_URL: stub.baseUrl,
      });
      expect(run.code).toBe(1);
      expect(run.stdout).not.toContain("sk_test_blizz");
      expect(run.stdout).toContain("***");
      expect(run.stdout).toContain("req_echo_cli");
    } finally {
      await stub.close();
    }
  }, 180_000);
});
