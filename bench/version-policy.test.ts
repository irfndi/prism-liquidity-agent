import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";

import { DbLive } from "../engine/db-service.js";
import { DbService, AuditService, type DbApi } from "../engine/services.js";
import { program } from "../engine/program.js";
import {
  VERSION_POLICY_PUBKEY_PEM,
  clearVersionPolicyForceHaltIfSource,
  evaluateVersionPolicy,
  fetchVersionPolicy,
  persistVersionPolicyCache,
  persistVersionPolicyForceHalt,
  resolveStoredVersionPolicy,
  versionPolicyBlocksAction,
  versionPolicyCache,
  versionPolicyCachedAt,
  versionPolicyFirstObservedAt,
  versionPolicyForceHalt,
  type EvaluateVersionPolicyInput,
  type VersionPolicyDatabase,
  type VersionPolicyDocument,
  type VersionPolicyForceHaltRecord,
} from "../engine/version-policy.js";
import { refreshVersionPolicyCache } from "../engine/update-check.js";
import {
  asFetch,
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeBinArray,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type RecordedMemory,
} from "./helpers.js";

const MS_PER_DAY = 86_400_000;
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const POLICY_URL = "https://policy.example/version-policy.json";
const SIGNATURE_URL = `${POLICY_URL}.sig`;

const keyPair = generateKeyPairSync("ed25519");
const publicKeyPem = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();

function signPayload(raw: string): string {
  return sign(null, Buffer.from(raw, "utf8"), keyPair.privateKey).toString("base64");
}

function policyDocument(overrides: Partial<VersionPolicyDocument> = {}): VersionPolicyDocument {
  return {
    schemaVersion: 1,
    channel: "stable",
    minSupported: "9.0.0",
    recommended: "9.1.0",
    graceDays: 2,
    publishedAt: new Date(NOW - 3 * MS_PER_DAY).toISOString(),
    ...overrides,
  };
}

function policyJson(overrides: Partial<VersionPolicyDocument> = {}): string {
  return JSON.stringify(policyDocument(overrides));
}

const DEFAULT_RAW = policyJson();
const DEFAULT_SIGNATURE = signPayload(DEFAULT_RAW);

function baseInput(
  overrides: Partial<EvaluateVersionPolicyInput> = {},
): EvaluateVersionPolicyInput {
  return {
    currentVersion: "0.7.3",
    nowMs: NOW,
    enabled: true,
    override: false,
    raw: DEFAULT_RAW,
    signature: DEFAULT_SIGNATURE,
    cachedAtMs: NOW,
    firstObservedAtMs: NOW - 1 * MS_PER_DAY,
    cacheMaxAgeMs: 259_200_000,
    requireSignature: true,
    publicKeyPem,
    forceHalt: null,
    forceUpdateEnabled: true,
    ...overrides,
  };
}

function policyConfig(overrides: Parameters<typeof defaultAppConfig>[0] = {}) {
  return defaultAppConfig({
    versionPolicyEnabled: true,
    versionPolicyUrl: POLICY_URL,
    versionPolicyCacheMaxAgeMs: 259_200_000,
    versionPolicyOverride: false,
    versionPolicyRequireSignature: true,
    ...overrides,
  });
}

function routedFetch(
  routes: Readonly<Record<string, { readonly status?: number; readonly body?: string }>>,
): typeof fetch {
  return asFetch(
    vi.fn(async (url: string) => {
      const route = routes[url];
      if (route === undefined) return new Response("not found", { status: 404 });
      return new Response(route.body ?? "", { status: route.status ?? 200 });
    }),
  );
}

function withDb<T>(fn: (db: DbApi) => Effect.Effect<T, Error>): Promise<T> {
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    return yield* fn(db);
  });
  return Effect.runPromise(effect.pipe(Effect.provide(DbLive(":memory:"))));
}

function seedPolicy(
  db: DbApi,
  raw: string,
  options: {
    readonly signature?: string;
    readonly cachedAtMs?: number;
    readonly firstObservedAtMs?: number;
    readonly nowMs?: number;
  } = {},
): Effect.Effect<void, Error> {
  const nowMs = options.nowMs ?? Date.now();
  return Effect.gen(function* () {
    yield* db.setMetadata("versionPolicyCache", raw);
    yield* db.setMetadata("versionPolicySignature", options.signature ?? "");
    yield* db.setMetadata("versionPolicyCachedAt", String(options.cachedAtMs ?? nowMs));
    yield* db.setMetadata(
      "versionPolicyFirstObservedAt",
      String(options.firstObservedAtMs ?? nowMs - 3_600_000),
    );
    // Keep the periodic auto-update check out of program tests (no network).
    yield* db.setMetadata("lastUpdateCheckAt", String(nowMs));
  });
}

describe("version policy pure evaluation + signature security", () => {
  it("exports an empty embedded public key until the release signing key lands", () => {
    expect(VERSION_POLICY_PUBKEY_PEM).toBe("");
  });

  it("verifies a valid Ed25519 signature and rejects tampered payload/signature/key", () => {
    expect(evaluateVersionPolicy(baseInput()).status).toBe("grace");

    const tamperedPayload = policyJson({ recommended: "9.2.0" });
    expect(evaluateVersionPolicy(baseInput({ raw: tamperedPayload })).status).toBe("disabled");

    const tamperedSignature = signPayload(policyJson({ recommended: "9.9.9" }));
    expect(evaluateVersionPolicy(baseInput({ signature: tamperedSignature })).blocksEnter).toBe(
      false,
    );

    const otherKey = generateKeyPairSync("ed25519");
    const otherPub = otherKey.publicKey.export({ type: "spki", format: "pem" }).toString();
    const wrongKeyResult = evaluateVersionPolicy(baseInput({ publicKeyPem: otherPub }));
    expect(wrongKeyResult.status).toBe("disabled");
    expect(wrongKeyResult.reason).toContain("invalid version policy signature");

    const malformedSig = evaluateVersionPolicy(baseInput({ signature: "not-base64!" }));
    expect(malformedSig.status).toBe("disabled");
  });

  it("fails open when no key is embedded, signature missing, or signature not required", () => {
    const noKey = evaluateVersionPolicy(baseInput({ publicKeyPem: "" }));
    expect(noKey.status).toBe("disabled");
    expect(noKey.blocksEnter).toBe(false);
    expect(noKey.reason).toContain("no version policy signing key embedded");

    const noSig = evaluateVersionPolicy(baseInput({ signature: null }));
    expect(noSig.status).toBe("disabled");
    expect(noSig.reason).toContain("missing version policy signature");

    const unsignedAccepted = evaluateVersionPolicy(
      baseInput({ signature: null, requireSignature: false, publicKeyPem: "" }),
    );
    expect(unsignedAccepted.status).toBe("grace");
    expect(unsignedAccepted.blocksEnter).toBe(false);

    const unsignedHalted = evaluateVersionPolicy(
      baseInput({
        signature: null,
        requireSignature: false,
        publicKeyPem: "",
        firstObservedAtMs: NOW - 10 * MS_PER_DAY,
      }),
    );
    expect(unsignedHalted.status).toBe("halted");
    expect(unsignedHalted.blocksEnter).toBe(true);
  });

  it("rejects every schema error with fail-open disabled", () => {
    const invalidDocs: ReadonlyArray<string> = [
      "{not json",
      "null",
      "[]",
      JSON.stringify({ ...policyDocument(), schemaVersion: 2 }),
      JSON.stringify({ ...policyDocument(), channel: "beta" }),
      JSON.stringify({ ...policyDocument(), minSupported: "not-semver" }),
      JSON.stringify({ ...policyDocument(), recommended: "1.2" }),
      JSON.stringify({ ...policyDocument(), graceDays: -1 }),
      JSON.stringify({ ...policyDocument(), graceDays: 1.5 }),
      JSON.stringify({ ...policyDocument(), graceDays: 999 }),
      JSON.stringify({ ...policyDocument(), publishedAt: "not-a-date" }),
      JSON.stringify({ ...policyDocument(), publishedAt: "2026-02-30T00:00:00.000Z" }),
      JSON.stringify({ ...policyDocument(), publishedAt: "2025-02-29T00:00:00.000Z" }),
      JSON.stringify({ ...policyDocument(), notesUrl: 42 }),
    ];
    for (const raw of invalidDocs) {
      const result = evaluateVersionPolicy(baseInput({ raw, signature: signPayload(raw) }));
      expect(result.status, raw).toBe("disabled");
      expect(result.blocksEnter).toBe(false);
      expect(result.policy).toBeNull();
    }
  });

  it("accepts a valid leap-day publishedAt and rejects an impossible calendar date", () => {
    const leapRaw = policyJson({ publishedAt: "2024-02-29T00:00:00.000Z" });
    const leap = evaluateVersionPolicy(
      baseInput({ raw: leapRaw, signature: signPayload(leapRaw) }),
    );
    expect(leap.status).toBe("grace");
    expect(leap.blocksEnter).toBe(false);

    const impossibleRaw = policyJson({ publishedAt: "2026-02-30T00:00:00.000Z" });
    const impossible = evaluateVersionPolicy(
      baseInput({ raw: impossibleRaw, signature: signPayload(impossibleRaw) }),
    );
    expect(impossible.status).toBe("disabled");
    expect(impossible.blocksEnter).toBe(false);
  });

  it("fails open when the observation clock is missing and when the grace deadline is unrepresentable", () => {
    const noClock = evaluateVersionPolicy(baseInput({ firstObservedAtMs: null }));
    expect(noClock.status).toBe("disabled");
    expect(noClock.blocksEnter).toBe(false);
    expect(noClock.reason).toContain("observation clock unavailable");

    const zeroClock = evaluateVersionPolicy(baseInput({ firstObservedAtMs: 0 }));
    expect(zeroClock.status).toBe("disabled");
    expect(zeroClock.blocksEnter).toBe(false);

    const maxDateIso = new Date(8.64e15).toISOString();
    const overflowRaw = policyJson({ publishedAt: maxDateIso, graceDays: 1 });
    const overflow = evaluateVersionPolicy(
      baseInput({
        raw: overflowRaw,
        signature: signPayload(overflowRaw),
        firstObservedAtMs: NOW,
      }),
    );
    expect(overflow.status).toBe("disabled");
    expect(overflow.blocksEnter).toBe(false);
    expect(overflow.reason).toContain("grace deadline out of range");
  });

  it("fails open on disabled policy, override, missing cache and stale cache", () => {
    const disabled = evaluateVersionPolicy(baseInput({ enabled: false }));
    expect(disabled).toMatchObject({ status: "disabled", blocksEnter: false, graceEndsAtMs: null });

    const overridden = evaluateVersionPolicy(baseInput({ override: true }));
    expect(overridden.status).toBe("disabled");
    expect(overridden.reason).toContain("VERSION_POLICY_OVERRIDE");
    expect(overridden.blocksEnter).toBe(false);

    expect(evaluateVersionPolicy(baseInput({ raw: null })).blocksEnter).toBe(false);

    const stale = evaluateVersionPolicy(
      baseInput({ cachedAtMs: NOW - 259_200_000 - 1, firstObservedAtMs: NOW - 10 * MS_PER_DAY }),
    );
    expect(stale.status).toBe("disabled");
    expect(stale.reason).toContain("stale");
    expect(stale.blocksEnter).toBe(false);
  });

  it("returns ok when currentVersion >= minSupported without blocking", () => {
    const equal = evaluateVersionPolicy(baseInput({ currentVersion: "9.0.0" }));
    expect(equal.status).toBe("ok");
    expect(equal.blocksEnter).toBe(false);
    expect(equal.graceEndsAtMs).toBeNull();
    expect(equal.reason).toBeNull();
    expect(equal.policy?.minSupported).toBe("9.0.0");

    const newer = evaluateVersionPolicy(baseInput({ currentVersion: "10.0.0" }));
    expect(newer.status).toBe("ok");
    expect(newer.blocksEnter).toBe(false);
  });

  it("computes grace deadline from max(publishedAt, firstObservedAt)", () => {
    // published 3d ago, first observed 1d ago, grace 2d -> ends 1d from now (grace).
    const grace = evaluateVersionPolicy(baseInput());
    expect(grace.status).toBe("grace");
    expect(grace.blocksEnter).toBe(false);
    expect(grace.graceEndsAtMs).toBe(NOW - MS_PER_DAY + 2 * MS_PER_DAY);
    expect(grace.reason).toContain("grace active until");

    // Offline node: old publishedAt (100d ago), first observed 1d ago -> still full grace.
    const offlineRaw = policyJson({
      publishedAt: new Date(NOW - 100 * MS_PER_DAY).toISOString(),
      graceDays: 2,
    });
    const offlineGrace = evaluateVersionPolicy(
      baseInput({
        raw: offlineRaw,
        signature: signPayload(offlineRaw),
        firstObservedAtMs: NOW - MS_PER_DAY,
      }),
    );
    expect(offlineGrace.status).toBe("grace");
    expect(offlineGrace.graceEndsAtMs).toBe(NOW + MS_PER_DAY);

    // Past grace -> halted and blocks ENTER.
    const halted = evaluateVersionPolicy(baseInput({ firstObservedAtMs: NOW - 10 * MS_PER_DAY }));
    expect(halted.status).toBe("halted");
    expect(halted.blocksEnter).toBe(true);
    expect(halted.reason).toContain("grace ended at");

    // Exact deadline boundary is past grace (now < deadline is grace only).
    const deadline = NOW - MS_PER_DAY + 2 * MS_PER_DAY;
    const atBoundary = evaluateVersionPolicy(baseInput({ nowMs: deadline, cachedAtMs: deadline }));
    expect(atBoundary.status).toBe("halted");
    expect(atBoundary.blocksEnter).toBe(true);
    const justBefore = evaluateVersionPolicy(
      baseInput({ nowMs: deadline - 1, cachedAtMs: deadline }),
    );
    expect(justBefore.status).toBe("grace");
    expect(justBefore.blocksEnter).toBe(false);

    // graceDays = 0 -> immediately halted after publication.
    const zeroGraceRaw = policyJson({ graceDays: 0 });
    const zeroGrace = evaluateVersionPolicy(
      baseInput({
        raw: zeroGraceRaw,
        signature: signPayload(zeroGraceRaw),
        firstObservedAtMs: NOW - 1_000,
      }),
    );
    expect(zeroGrace.status).toBe("halted");
    expect(zeroGrace.blocksEnter).toBe(true);
  });

  it("legacy force-update metadata halts only ENTER and self-clears after update", () => {
    const forceHalt = {
      active: true,
      source: "force-update" as const,
      requiredVersion: "9.0.0",
      reason: "install is 15 days old",
      recordedAtMs: NOW,
    };
    const halted = evaluateVersionPolicy(baseInput({ raw: null, signature: null, forceHalt }));
    expect(halted.status).toBe("halted");
    expect(halted.blocksEnter).toBe(true);
    expect(halted.reason).toContain("install is 15 days old");

    const updated = evaluateVersionPolicy(
      baseInput({ raw: null, signature: null, currentVersion: "9.0.0", forceHalt }),
    );
    expect(updated.blocksEnter).toBe(false);

    const overridden = evaluateVersionPolicy(
      baseInput({ raw: null, signature: null, override: true, forceHalt }),
    );
    expect(overridden.status).toBe("disabled");
    expect(overridden.blocksEnter).toBe(false);
  });

  it("keeps force-update halt independent of VERSION_POLICY_ENABLED, override-first, and respects forceUpdateEnabled", () => {
    const forceHalt: VersionPolicyForceHaltRecord = {
      active: true,
      source: "force-update",
      requiredVersion: "9.0.0",
      reason: "install is 15 days old",
      recordedAtMs: NOW,
    };
    const policyDisabled = evaluateVersionPolicy(
      baseInput({
        enabled: false,
        raw: null,
        signature: null,
        forceUpdateEnabled: true,
        forceHalt,
      }),
    );
    expect(policyDisabled.status).toBe("halted");
    expect(policyDisabled.blocksEnter).toBe(true);

    const overridden = evaluateVersionPolicy(
      baseInput({
        enabled: false,
        override: true,
        raw: null,
        signature: null,
        forceUpdateEnabled: true,
        forceHalt,
      }),
    );
    expect(overridden.status).toBe("disabled");
    expect(overridden.blocksEnter).toBe(false);

    const forceDisabled = evaluateVersionPolicy(
      baseInput({
        enabled: false,
        raw: null,
        signature: null,
        forceUpdateEnabled: false,
        forceHalt,
      }),
    );
    expect(forceDisabled.status).toBe("disabled");
    expect(forceDisabled.blocksEnter).toBe(false);
  });

  it("versionPolicyBlocksAction blocks ONLY ENTER", () => {
    const halted = { blocksEnter: true };
    expect(versionPolicyBlocksAction("ENTER", halted)).toBe(true);
    for (const action of [
      "EXIT",
      "REBALANCE",
      "HOLD",
      "SETTLEMENT",
      "CLAIM",
      "RECONCILE",
      "CLOSE",
      "",
      "enter",
    ]) {
      expect(versionPolicyBlocksAction(action, halted), action).toBe(false);
    }
    expect(versionPolicyBlocksAction("ENTER", { blocksEnter: false })).toBe(false);
  });

  it("fast-check properties: non-ENTER never blocked and fail-open states never block ENTER", async () => {
    await fc.assert(
      fc.property(fc.string(), fc.boolean(), (action, blocksEnter) => {
        const blocked = versionPolicyBlocksAction(action, { blocksEnter });
        expect(blocked).toBe(action === "ENTER" && blocksEnter);
        if (action !== "ENTER") expect(blocked).toBe(false);
      }),
    );
    await fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (enabled, override) => {
        const result = evaluateVersionPolicy(baseInput({ enabled, override }));
        if (!enabled || override) expect(result.blocksEnter).toBe(false);
      }),
    );
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: 0, max: 20 }),
        (graceDays, ageDays) => {
          const firstObservedAtMs = NOW - ageDays * MS_PER_DAY;
          const raw = policyJson({
            graceDays,
            publishedAt: new Date(firstObservedAtMs).toISOString(),
          });
          const result = evaluateVersionPolicy(
            baseInput({
              raw,
              signature: signPayload(raw),
              firstObservedAtMs,
              nowMs: NOW,
              cachedAtMs: NOW,
            }),
          );
          expect(result.blocksEnter).toBe(firstObservedAtMs + graceDays * MS_PER_DAY <= NOW);
        },
      ),
    );
    await fc.assert(
      fc.property(fc.constantFrom("9.0.0", "9.1.0", "10.0.0"), (currentVersion) => {
        const result = evaluateVersionPolicy(baseInput({ currentVersion }));
        expect(result.status).toBe("ok");
        expect(result.blocksEnter).toBe(false);
      }),
    );
  });
});

describe("fetchVersionPolicy + metadata persistence", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches policy + detached signature with timeout signal and never throws", async () => {
    const raw = policyJson();
    const signature = signPayload(raw);
    const calls: Array<{ readonly url: string; readonly hasSignal: boolean }> = [];
    const fetchImpl = asFetch(
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, hasSignal: init?.signal instanceof AbortSignal });
        if (url === POLICY_URL) return new Response(raw, { status: 200 });
        if (url === SIGNATURE_URL) return new Response(signature, { status: 200 });
        return new Response("not found", { status: 404 });
      }),
    );

    const result = await fetchVersionPolicy({
      policyUrl: POLICY_URL,
      fetchImpl,
      nowMs: NOW,
      timeoutMs: 1_500,
    });
    expect(result.ok).toBe(true);
    expect(result.raw).toBe(raw);
    expect(result.signature).toBe(signature);
    expect(result.fetchedAtMs).toBe(NOW);
    expect(calls).toEqual([
      { url: POLICY_URL, hasSignal: true },
      { url: SIGNATURE_URL, hasSignal: true },
    ]);
  });

  it("returns notPublished on 404, fetch failure on HTTP/network error, null signature when sig 404", async () => {
    const notPublished = await fetchVersionPolicy({
      policyUrl: POLICY_URL,
      fetchImpl: routedFetch({}),
      nowMs: NOW,
    });
    expect(notPublished.ok).toBe(false);
    expect(notPublished.notPublished).toBe(true);
    expect(notPublished.reason).toBeNull();

    const httpError = await fetchVersionPolicy({
      policyUrl: POLICY_URL,
      fetchImpl: routedFetch({ [POLICY_URL]: { status: 500, body: "boom" } }),
      nowMs: NOW,
    });
    expect(httpError.ok).toBe(false);
    expect(httpError.reason).toContain("500");

    const networkError = await fetchVersionPolicy({
      policyUrl: POLICY_URL,
      fetchImpl: asFetch(
        vi.fn(async () => {
          throw new Error("offline");
        }),
      ),
      nowMs: NOW,
    });
    expect(networkError.ok).toBe(false);
    expect(networkError.reason).toContain("offline");

    const noSignature = await fetchVersionPolicy({
      policyUrl: POLICY_URL,
      fetchImpl: routedFetch({
        [POLICY_URL]: { body: policyJson() },
        [SIGNATURE_URL]: { status: 404 },
      }),
      nowMs: NOW,
    });
    expect(noSignature.ok).toBe(true);
    expect(noSignature.signature).toBeNull();

    const insecure = await fetchVersionPolicy({
      policyUrl: "http://policy.example/version-policy.json",
      fetchImpl: routedFetch({}),
      nowMs: NOW,
    });
    expect(insecure.ok).toBe(false);
    expect(insecure.reason).toContain("https");

    const noRepo = await fetchVersionPolicy({ nowMs: NOW });
    expect(noRepo.ok).toBe(false);
  });

  it("refresh persists a verified policy + firstObservedAt and records enter-only halt metadata", async () => {
    const raw = policyJson({
      graceDays: 0,
      publishedAt: new Date(NOW - 10 * MS_PER_DAY).toISOString(),
    });
    const fetchImpl = routedFetch({
      [POLICY_URL]: { body: raw },
      [SIGNATURE_URL]: { body: signPayload(raw) },
    });
    const config = policyConfig();
    const result = await withDb((db) =>
      Effect.gen(function* () {
        const first = yield* refreshVersionPolicyCache(config, db, {
          fetchImpl,
          nowMs: NOW,
          currentVersion: "0.7.3",
          publicKeyPem,
        });
        const cache = yield* versionPolicyCache(db);
        const cachedAt = yield* versionPolicyCachedAt(db);
        const firstObserved = yield* versionPolicyFirstObservedAt(db);
        const halt = yield* versionPolicyForceHalt(db);
        // Same payload keeps the first observation timestamp.
        const second = yield* refreshVersionPolicyCache(config, db, {
          fetchImpl,
          nowMs: NOW + 60_000,
          currentVersion: "0.7.3",
          publicKeyPem,
        });
        const cachedAtAfter = yield* versionPolicyCachedAt(db);
        const firstObservedAfter = yield* versionPolicyFirstObservedAt(db);
        return {
          first,
          second,
          cache,
          cachedAt,
          cachedAtAfter,
          firstObserved,
          firstObservedAfter,
          halt,
        };
      }),
    );
    expect(result.first.status).toBe("halted");
    expect(result.first.blocksEnter).toBe(true);
    expect(result.second.blocksEnter).toBe(true);
    expect(result.cache).toBe(raw);
    expect(result.cachedAt).toBe(NOW);
    expect(result.cachedAtAfter).toBe(NOW + 60_000);
    expect(result.firstObserved).toBe(NOW);
    expect(result.firstObservedAfter).toBe(NOW);
    expect(result.halt).toMatchObject({
      active: true,
      source: "version-policy",
      requiredVersion: "9.0.0",
    });
  });

  it("refresh rejects invalid signature without poisoning the cache (fail-open)", async () => {
    const raw = policyJson();
    const tampered = policyJson({ recommended: "9.9.9" });
    const config = policyConfig();
    const result = await withDb((db) =>
      Effect.gen(function* () {
        const evalResult = yield* refreshVersionPolicyCache(config, db, {
          fetchImpl: routedFetch({
            [POLICY_URL]: { body: raw },
            [SIGNATURE_URL]: { body: signPayload(tampered) },
          }),
          nowMs: NOW,
          currentVersion: "0.7.3",
          publicKeyPem,
        });
        const cache = yield* versionPolicyCache(db);
        const halt = yield* versionPolicyForceHalt(db);
        return { evalResult, cache, halt };
      }),
    );
    expect(result.evalResult.status).toBe("disabled");
    expect(result.evalResult.blocksEnter).toBe(false);
    expect(result.cache).toBeNull();
    expect(result.halt).toBeNull();
  });

  it("refresh fails open on fetch failure/staleness; stored policy still enforces when fresh", async () => {
    const config = policyConfig();
    const raw = policyJson({
      graceDays: 0,
      publishedAt: new Date(NOW - 10 * MS_PER_DAY).toISOString(),
    });
    const offlineFetch = asFetch(
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );

    const noCache = await withDb((db) =>
      refreshVersionPolicyCache(config, db, {
        fetchImpl: offlineFetch,
        nowMs: NOW,
        currentVersion: "0.7.3",
        publicKeyPem,
      }),
    );
    expect(noCache.status).toBe("disabled");
    expect(noCache.blocksEnter).toBe(false);

    const freshCached = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.setMetadata("versionPolicyCache", raw);
        yield* db.setMetadata("versionPolicySignature", signPayload(raw));
        yield* db.setMetadata("versionPolicyCachedAt", String(NOW));
        yield* db.setMetadata("versionPolicyFirstObservedAt", String(NOW));
        return yield* resolveStoredVersionPolicy(config, db, NOW, {
          currentVersion: "0.7.3",
          publicKeyPem,
        });
      }),
    );
    expect(freshCached.status).toBe("halted");
    expect(freshCached.blocksEnter).toBe(true);

    const staleCached = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.setMetadata("versionPolicyCache", raw);
        yield* db.setMetadata("versionPolicySignature", signPayload(raw));
        yield* db.setMetadata("versionPolicyCachedAt", String(NOW - 259_200_000 - 1));
        yield* db.setMetadata("versionPolicyFirstObservedAt", String(NOW - 10 * MS_PER_DAY));
        return yield* resolveStoredVersionPolicy(config, db, NOW, {
          currentVersion: "0.7.3",
          publicKeyPem,
        });
      }),
    );
    expect(staleCached.status).toBe("disabled");
    expect(staleCached.blocksEnter).toBe(false);

    const offlineGrace = await withDb((db) =>
      Effect.gen(function* () {
        const offlineRaw = policyJson({
          publishedAt: new Date(NOW - 100 * MS_PER_DAY).toISOString(),
          graceDays: 2,
        });
        yield* db.setMetadata("versionPolicyCache", offlineRaw);
        yield* db.setMetadata("versionPolicySignature", signPayload(offlineRaw));
        yield* db.setMetadata("versionPolicyCachedAt", String(NOW));
        yield* db.setMetadata("versionPolicyFirstObservedAt", String(NOW - MS_PER_DAY));
        return yield* resolveStoredVersionPolicy(config, db, NOW, {
          currentVersion: "0.7.3",
          publicKeyPem,
        });
      }),
    );
    expect(offlineGrace.status).toBe("grace");
    expect(offlineGrace.blocksEnter).toBe(false);
    expect(offlineGrace.graceEndsAtMs).toBe(NOW + MS_PER_DAY);
  });

  it("override and disabled policy never block even with a fresh halted cache", async () => {
    const raw = policyJson({
      graceDays: 0,
      publishedAt: new Date(NOW - 10 * MS_PER_DAY).toISOString(),
    });
    const seed = (db: DbApi) =>
      Effect.gen(function* () {
        yield* db.setMetadata("versionPolicyCache", raw);
        yield* db.setMetadata("versionPolicySignature", signPayload(raw));
        yield* db.setMetadata("versionPolicyCachedAt", String(NOW));
        yield* db.setMetadata("versionPolicyFirstObservedAt", String(NOW));
      });
    const override = await withDb((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        return yield* resolveStoredVersionPolicy(
          policyConfig({ versionPolicyOverride: true }),
          db,
          NOW,
          {
            currentVersion: "0.7.3",
            publicKeyPem,
          },
        );
      }),
    );
    expect(override.status).toBe("disabled");
    expect(override.blocksEnter).toBe(false);

    const disabled = await withDb((db) =>
      Effect.gen(function* () {
        yield* seed(db);
        return yield* resolveStoredVersionPolicy(
          policyConfig({ versionPolicyEnabled: false }),
          db,
          NOW,
          {
            currentVersion: "0.7.3",
            publicKeyPem,
          },
        );
      }),
    );
    expect(disabled.status).toBe("disabled");
    expect(disabled.blocksEnter).toBe(false);
  });

  it("resolveStoredVersionPolicy fails open without firstObservedAt and respects forceUpdateEnabled for legacy halts", async () => {
    const raw = policyJson({
      graceDays: 0,
      publishedAt: new Date(NOW - 10 * MS_PER_DAY).toISOString(),
    });
    const noClock = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.setMetadata("versionPolicyCache", raw);
        yield* db.setMetadata("versionPolicySignature", signPayload(raw));
        yield* db.setMetadata("versionPolicyCachedAt", String(NOW));
        return yield* resolveStoredVersionPolicy(policyConfig(), db, NOW, {
          currentVersion: "0.7.3",
          publicKeyPem,
        });
      }),
    );
    expect(noClock.status).toBe("disabled");
    expect(noClock.blocksEnter).toBe(false);

    const legacyForce: VersionPolicyForceHaltRecord = {
      active: true,
      source: "force-update",
      requiredVersion: "9.0.0",
      reason: "legacy force halt",
      recordedAtMs: NOW,
    };
    const forceOn = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.setMetadata("versionPolicyForceHalt", JSON.stringify(legacyForce));
        return yield* resolveStoredVersionPolicy(
          policyConfig({ versionPolicyEnabled: false, forceUpdateEnabled: true }),
          db,
          NOW,
          { currentVersion: "0.7.3", publicKeyPem },
        );
      }),
    );
    expect(forceOn.status).toBe("halted");
    expect(forceOn.blocksEnter).toBe(true);

    const forceOff = await withDb((db) =>
      Effect.gen(function* () {
        yield* db.setMetadata("versionPolicyForceHalt", JSON.stringify(legacyForce));
        return yield* resolveStoredVersionPolicy(
          policyConfig({ versionPolicyEnabled: false, forceUpdateEnabled: false }),
          db,
          NOW,
          { currentVersion: "0.7.3", publicKeyPem },
        );
      }),
    );
    expect(forceOff.status).toBe("disabled");
    expect(forceOff.blocksEnter).toBe(false);
  });
});

describe("metadata persistence helpers", () => {
  it("persists the policy cache in one atomic setMetadataBatch call, with sequential fallback", async () => {
    const batchCalls: Array<ReadonlyArray<{ readonly key: string; readonly value: string }>> = [];
    const singleCalls: Array<{ readonly key: string; readonly value: string }> = [];
    const batchDb: VersionPolicyDatabase = {
      getMetadata: () => Effect.succeed(null),
      setMetadata: (key, value) => {
        singleCalls.push({ key, value });
        return Effect.void;
      },
      setMetadataBatch: (entries) => {
        batchCalls.push(entries);
        return Effect.void;
      },
    };
    await Effect.runPromise(
      persistVersionPolicyCache(batchDb, {
        raw: '{"a":1}',
        signature: "sig",
        fetchedAtMs: NOW,
        firstObservedAtMs: NOW - 5,
      }),
    );
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]).toEqual([
      { key: "versionPolicyCache", value: '{"a":1}' },
      { key: "versionPolicySignature", value: "sig" },
      { key: "versionPolicyCachedAt", value: String(NOW) },
      { key: "versionPolicyFirstObservedAt", value: String(NOW - 5) },
    ]);
    expect(singleCalls).toHaveLength(0);

    const fallbackDb: VersionPolicyDatabase = {
      getMetadata: () => Effect.succeed(null),
      setMetadata: (key, value) => {
        singleCalls.push({ key, value });
        return Effect.void;
      },
    };
    await Effect.runPromise(
      persistVersionPolicyCache(fallbackDb, {
        raw: '{"a":1}',
        signature: "sig",
        fetchedAtMs: NOW,
        firstObservedAtMs: NOW - 5,
      }),
    );
    expect(singleCalls).toHaveLength(4);
  });

  it("isolates per-source halt keys against clear interleaving and reads legacy records", async () => {
    const store = new Map<string, string>();
    const db: VersionPolicyDatabase = {
      getMetadata: (key) => Effect.succeed(store.get(key) ?? null),
      setMetadata: (key, value) =>
        Effect.sync(() => {
          store.set(key, value);
        }),
    };
    const forceRecord: VersionPolicyForceHaltRecord = {
      active: true,
      source: "force-update",
      requiredVersion: "9.0.0",
      reason: "legacy force halt",
      recordedAtMs: NOW,
    };
    const remoteRecord: VersionPolicyForceHaltRecord = {
      active: true,
      source: "version-policy",
      requiredVersion: "9.1.0",
      reason: "remote policy halt",
      recordedAtMs: NOW + 1,
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* persistVersionPolicyForceHalt(db, forceRecord);
        yield* persistVersionPolicyForceHalt(db, remoteRecord);
        expect(store.get("versionPolicyForceHalt:force-update")).toContain("force-update");
        expect(store.get("versionPolicyForceHalt:remote")).toContain("version-policy");
        expect(yield* versionPolicyForceHalt(db)).toEqual(forceRecord);

        yield* clearVersionPolicyForceHaltIfSource(db, "version-policy");
        expect(yield* versionPolicyForceHalt(db)).toEqual(forceRecord);

        yield* clearVersionPolicyForceHaltIfSource(db, "force-update");
        expect(yield* versionPolicyForceHalt(db)).toBeNull();

        yield* persistVersionPolicyForceHalt(db, forceRecord);
        yield* persistVersionPolicyForceHalt(db, remoteRecord);
        yield* clearVersionPolicyForceHaltIfSource(db, "force-update");
        expect(yield* versionPolicyForceHalt(db)).toEqual(remoteRecord);
      }),
    );

    store.clear();
    store.set("versionPolicyForceHalt", JSON.stringify(forceRecord));
    expect(await Effect.runPromise(versionPolicyForceHalt(db))).toEqual(forceRecord);
    await Effect.runPromise(clearVersionPolicyForceHaltIfSource(db, "force-update"));
    expect(await Effect.runPromise(versionPolicyForceHalt(db))).toBeNull();
  });
});

// ─── Program integration: shared ENTER tail + idle-redeploy + proposals ──────

const POOL = "PoolVersionPolicy1111111111111111111111111111";

function haltedPolicyRaw(nowMs: number): string {
  return JSON.stringify({
    schemaVersion: 1,
    channel: "stable",
    minSupported: "999.0.0",
    recommended: "999.0.0",
    graceDays: 0,
    publishedAt: new Date(nowMs - 86_400_000).toISOString(),
  });
}

const VERSION_GATE_OVERRIDES = {
  versionPolicyEnabled: true,
  versionPolicyOverride: false,
  versionPolicyRequireSignature: false,
  versionPolicyCacheMaxAgeMs: 259_200_000,
} as const;

describe("version gate program integration", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks the normal ENTER in the shared tail, audits [version-gate], warns memory, and never counts a failure", async () => {
    const memories: RecordedMemory[] = [];
    const nowMs = Date.now();
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(addr === POOL ? makeDatapiStats({ address: addr }) : null),
      },
      memoryRecorded: memories,
      configOverrides: { watchlistPools: [POOL], ...VERSION_GATE_OVERRIDES },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* seedPolicy(db, haltedPolicyRaw(nowMs), { nowMs });
      yield* runProgramCycle(program, { fallbackMs: 1_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      const positions = yield* db.getAllPositions();
      return { decisions, positions };
    });
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<{
              action: string;
              reasoning: string;
              executed: boolean;
              riskResult: { approved: boolean; reason: string };
            }>;
            positions: ReadonlyArray<unknown>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(result.positions).toHaveLength(0);
    const gate = result.decisions.filter(
      (d) => d.action === "ENTER" && d.reasoning.startsWith("[version-gate]"),
    );
    expect(gate.length).toBeGreaterThanOrEqual(1);
    expect(gate[0]!.executed).toBe(false);
    expect(gate[0]!.riskResult.approved).toBe(false);
    expect(gate[0]!.reasoning).toContain("enter-only halt");
    expect(
      memories.some(
        (m) =>
          m.category === "warning" &&
          m.content.includes("[version-gate]") &&
          m.poolAddress === POOL,
      ),
    ).toBe(true);
  }, 15_000);

  it("blocks idle-redeploy ENTER via its own [version-gate] path while the shared tail also blocks", async () => {
    const memories: RecordedMemory[] = [];
    const nowMs = Date.now();
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(addr === POOL ? makeDatapiStats({ address: addr }) : null),
      },
      memoryRecorded: memories,
      configOverrides: {
        watchlistPools: [POOL],
        idleRedeployEnabled: true,
        idleRedeployThresholdUsd: 500,
        idleRedeployMaxSizeUsd: 2000,
        maxPositionsPerPool: 2,
        maxOpenPositions: 5,
        ...VERSION_GATE_OVERRIDES,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* seedPolicy(db, haltedPolicyRaw(nowMs), { nowMs });
      yield* runProgramCycle(program, { fallbackMs: 1_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      const positions = yield* db.getAllPositions();
      return { decisions, positions };
    });
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<{ action: string; reasoning: string; executed: boolean }>;
            positions: ReadonlyArray<unknown>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(result.positions).toHaveLength(0);
    expect(
      result.decisions.some(
        (d) =>
          d.action === "ENTER" &&
          d.reasoning.startsWith("[version-gate]") &&
          d.reasoning.includes("redeploy ENTER skipped") &&
          !d.executed,
      ),
    ).toBe(true);
    expect(result.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(
      memories.some((m) => m.category === "warning" && m.content.includes("Idle redeploy skipped")),
    ).toBe(true);
  }, 15_000);

  it("blocks a proposal-applied ENTER while retaining the approved proposal for retry", async () => {
    const memories: RecordedMemory[] = [];
    const nowMs = Date.now();
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(addr === POOL ? makeDatapiStats({ address: addr }) : null),
      },
      memoryRecorded: memories,
      configOverrides: {
        watchlistPools: [POOL],
        agentProposalMode: "supervised",
        ...VERSION_GATE_OVERRIDES,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* seedPolicy(db, haltedPolicyRaw(nowMs), { nowMs });
      yield* db.insertProposal(
        {
          proposalId: "p-version",
          source: "cli",
          action: "ENTER",
          poolAddress: POOL,
          confidence: 0.8,
          positionSizeUsd: 1000,
          reasoning: "approved entry blocked by version policy",
          proposedAt: nowMs,
          expiresAt: nowMs + 300_000,
          status: "pending",
        },
        50,
      );
      yield* db.setProposalStatus("p-version", "approved");
      yield* runProgramCycle(program, { fallbackMs: 1_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      const positions = yield* db.getAllPositions();
      const proposal = yield* db.getProposal("p-version");
      return { decisions, positions, proposal };
    });
    const result = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<{ action: string; reasoning: string; executed: boolean }>;
            positions: ReadonlyArray<unknown>;
            proposal: { readonly status: string } | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(result.positions).toHaveLength(0);
    expect(result.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(
      result.decisions.some(
        (d) => d.action === "ENTER" && d.reasoning.startsWith("[version-gate]"),
      ),
    ).toBe(true);
    // Capacity-style skip retains the approved proposal for retry once the
    // version policy clears (never rejected/dropped as an execution failure).
    expect(result.proposal?.status).toBe("approved");
  }, 15_000);

  it("keeps deterministic EXIT free while the version gate halts new ENTERs", async () => {
    const nowMs = Date.now();
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, tvlUsd: 60_000 }) }),
      datapi: {
        getPoolData: (addr: string) =>
          Effect.succeed(addr === POOL ? makeDatapiStats({ address: addr, tvlUsd: 60_000 }) : null),
      },
      configOverrides: {
        watchlistPools: [POOL],
        tvlDropExitPct: 0.3,
        ...VERSION_GATE_OVERRIDES,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* seedPolicy(db, haltedPolicyRaw(nowMs), { nowMs });
      yield* db.savePosition(
        makePosition({ poolAddress: POOL, depositedUsd: 1_000, currentValueUsd: 1_000 }),
      );
      yield* db.saveSnapshot({
        poolAddress: POOL,
        timestamp: nowMs - 600_000,
        activeBinId: 5000,
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 60,
        currentPrice: 150,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        statsSource: "datapi",
        binArray: makeBinArray(),
      });
      yield* runProgramCycle(program, { fallbackMs: 1_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return decisions;
    });
    const decisions = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          ReadonlyArray<{ action: string; reasoning: string; executed: boolean }>,
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const exits = decisions.filter((d) => d.action === "EXIT" && d.executed);
    expect(exits.length).toBeGreaterThanOrEqual(1);
    expect(exits[0]!.reasoning).toContain("[tvl-drop]");
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);
});

// ─── CLI preview: prism update --check-policy --json ─────────────────────────

describe("CLI prism update --check-policy --json", () => {
  const originalDbPath = process.env.SQLITE_DB_PATH;
  let tempDir: string | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "prism-version-policy-cli-"));
    process.env.SQLITE_DB_PATH = originalDbPath;
  });

  afterEach(() => {
    if (originalDbPath === undefined) delete process.env.SQLITE_DB_PATH;
    else process.env.SQLITE_DB_PATH = originalDbPath;
    if (tempDir !== null) rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  function cliEnv(dir: string, extra: Partial<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NO_COLOR: "1",
      HOME: dir,
      PRISM_CONFIG_DIR: join(dir, ".config", "prism"),
      PRISM_DATA_DIR: join(dir, ".local", "share", "prism"),
      SQLITE_DB_PATH: join(dir, "prism.db"),
      VERSION_POLICY_URL: "https://127.0.0.1:1/version-policy.json",
      ...extra,
    };
    return env;
  }

  interface PolicyPreviewEnvelope {
    readonly policyStatus?: string;
    readonly blocksEnter?: boolean;
    readonly enterAllowed?: boolean;
    readonly minSupported?: string;
    readonly graceEndsAt?: string | null;
    readonly versionPolicyOverride?: boolean;
  }

  function runCheckPolicy(env: NodeJS.ProcessEnv) {
    const cli = join(fileURLToPath(new URL(".", import.meta.url)), "..", "cli", "index.ts");
    const result = Bun.spawnSync([process.execPath, cli, "update", "--check-policy", "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const stdout = new TextDecoder().decode(result.stdout);
    const lines = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{"));
    const last = lines[lines.length - 1];
    if (last === undefined) {
      throw new Error(
        `no JSON envelope: ${stdout}\nSTDERR:${new TextDecoder().decode(result.stderr)}`,
      );
    }
    // SAFETY: stdout envelope is emitted by our own CLI `--check-policy --json` path.
    const payload = JSON.parse(last) as PolicyPreviewEnvelope;
    return { exitCode: result.exitCode, payload };
  }

  it("reports a halted cached policy and enterAllowed=false without process exit", async () => {
    const dir = tempDir!;
    const dbPath = join(dir, "prism.db");
    const nowMs = Date.now();
    const raw = haltedPolicyRaw(nowMs);
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata("versionPolicyCache", raw);
        yield* db.setMetadata("versionPolicySignature", "");
        yield* db.setMetadata("versionPolicyCachedAt", String(nowMs));
        yield* db.setMetadata("versionPolicyFirstObservedAt", String(nowMs - 3_600_000));
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    const { exitCode, payload } = runCheckPolicy(
      cliEnv(dir, {
        VERSION_POLICY_ENABLED: "true",
        VERSION_POLICY_OVERRIDE: "false",
        VERSION_POLICY_REQUIRE_SIGNATURE: "false",
      }),
    );
    expect(exitCode).toBe(0);
    expect(payload.policyStatus).toBe("halted");
    expect(payload.blocksEnter).toBe(true);
    expect(payload.enterAllowed).toBe(false);
    expect(payload.minSupported).toBe("999.0.0");
    expect(payload.graceEndsAt).toContain("T");
  }, 30_000);

  it("reports override as disabled/fail-open (ENTER allowed)", () => {
    const dir = tempDir!;
    const { exitCode, payload } = runCheckPolicy(
      cliEnv(dir, {
        VERSION_POLICY_OVERRIDE: "true",
        VERSION_POLICY_ENABLED: "true",
      }),
    );
    expect(exitCode).toBe(0);
    expect(payload.policyStatus).toBe("disabled");
    expect(payload.blocksEnter).toBe(false);
    expect(payload.enterAllowed).toBe(true);
    expect(payload.versionPolicyOverride).toBe(true);
  }, 30_000);
});
