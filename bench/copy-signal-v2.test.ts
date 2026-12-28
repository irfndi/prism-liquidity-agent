/**
 * Copy-signal v2 signed wire envelope (marketplace Mode B local foundation).
 *
 * Ephemeral Ed25519 keypairs only. Covers deterministic sign/verify, tamper
 * and schema rejection, expiry/future-skew, replay/out-of-order sequence
 * protection, follower-local cap scaling and EXIT sovereignty, fail-open
 * compilation, additive v2 feed routing with v1 compatibility, and local
 * `copy-feed` CLI sign/verify/compile modes.
 */
// oxlint-disable anti-slop/no-shape-in-symbol-names -- copy-signal v2 wire contract fixes the
// optional `shape` field name (spot/curve/bidask/auto, issue #500).
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  COPY_SIGNAL_V2_SCHEMA_VERSION,
  CopySignalReplayGuard,
  compileFollowerCopySignalV2,
  evaluateCopySignalV2,
  signCopySignalV2,
  verifyCopySignalV2,
  type CopySignalV2Envelope,
  type CopySignalV2Payload,
  type CopySignalV2Verdict,
} from "../engine/copy-signal-v2.js";
import {
  pruneV2Envelopes,
  route,
  validateObservation,
  type FeedOptions,
  type FeedState,
} from "../engine/copy-signal-feed.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const POOL = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYsLVL9zYtAWWM";
const FEED_ID = "sol-runner-feed";
const NOW = 1_800_000_000_000;
const tmpRoots: string[] = [];

afterAll(() => {
  for (const root of tmpRoots) {
    if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  }
});

interface KeyMaterial {
  readonly privateKey: KeyObject;
  readonly privateKeyPem: string;
  readonly publicKey: KeyObject;
  readonly publicKeyPem: string;
}

function makeKeyPair(): KeyMaterial {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey,
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: pair.publicKey,
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function payload(overrides: Partial<CopySignalV2Payload> = {}): CopySignalV2Payload {
  return {
    schemaVersion: COPY_SIGNAL_V2_SCHEMA_VERSION,
    feedId: FEED_ID,
    seq: 1,
    creatorHandle: "@alice",
    creatorWallet: WALLET,
    poolAddress: POOL,
    action: "ENTER",
    confidence: 0.8,
    observedAt: NOW - 1_000,
    expiresAt: NOW + 60_000,
    ...overrides,
  };
}

function signed(
  keys: KeyMaterial,
  overrides: Partial<CopySignalV2Payload> = {},
): CopySignalV2Envelope {
  return signCopySignalV2(payload(overrides), keys.privateKey);
}

function parseCliJson<T>(text: string): T {
  // SAFETY: local copy-feed CLI modes emit one documented JSON envelope; fields are asserted below.
  return JSON.parse(text) as T;
}

function verifyOk(envelope: CopySignalV2Envelope, keys: KeyMaterial): CopySignalV2Envelope {
  const verdict = verifyCopySignalV2(envelope, {
    nowMs: NOW,
    publicKeyPem: keys.publicKeyPem,
  });
  expect(verdict.ok).toBe(true);
  return verdict.ok ? verdict.envelope : envelope;
}

function verifyCode(verdict: CopySignalV2Verdict, expectedCode: string): void {
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) expect(verdict.code).toBe(expectedCode);
}

describe("copy-signal v2 signed wire envelope", () => {
  it("signs deterministically and verifies from object, JSON, PEM, or KeyObject", () => {
    const keys = makeKeyPair();
    const range = { lowerBinId: -12, upperBinId: 18 };
    const body = payload({ seq: 4, weight: 0.5, range, shape: "curve" });
    const envelope = signCopySignalV2(body, keys.privateKey);
    const fromPem = signCopySignalV2(body, keys.privateKeyPem);
    const reordered = signCopySignalV2(
      {
        ...payload({ seq: 4, weight: 0.5 }),
        range,
        shape: "curve",
      },
      keys.privateKey,
    );

    expect(envelope.schemaVersion).toBe(2);
    expect(Buffer.from(envelope.signature, "base64")).toHaveLength(64);
    expect(fromPem.signature).toBe(envelope.signature);
    expect(reordered.signature).toBe(envelope.signature);

    const verifiedPem = verifyCopySignalV2(envelope, {
      nowMs: NOW,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(verifiedPem.ok).toBe(true);
    if (verifiedPem.ok) {
      expect(verifiedPem.envelope.feedId).toBe(FEED_ID);
      expect(verifiedPem.envelope.seq).toBe(4);
      expect(verifiedPem.envelope.weight).toBe(0.5);
      expect(verifiedPem.envelope.range).toEqual(range);
      expect(verifiedPem.envelope["shape"]).toBe("curve");
    }
    const verifiedKeyObject = verifyCopySignalV2(JSON.stringify(envelope), {
      nowMs: NOW,
      publicKeyPem: keys.publicKey,
    });
    expect(verifiedKeyObject.ok).toBe(true);
    expect(verifyOk(envelope, keys).signature).toBe(envelope.signature);
  });

  it("rejects tampered payloads, signatures, wrong keys, and malformed envelopes", () => {
    const keys = makeKeyPair();
    const other = makeKeyPair();
    const envelope = signed(keys, { seq: 1 });

    verifyCode(
      verifyCopySignalV2(
        { ...envelope, confidence: 0.9 },
        { nowMs: NOW, publicKeyPem: keys.publicKeyPem },
      ),
      "signature_invalid",
    );
    verifyCode(
      verifyCopySignalV2(
        { ...envelope, action: "EXIT" },
        { nowMs: NOW, publicKeyPem: keys.publicKeyPem },
      ),
      "signature_invalid",
    );
    const flipped = Buffer.from(envelope.signature, "base64");
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    verifyCode(
      verifyCopySignalV2(
        { ...envelope, signature: flipped.toString("base64") },
        { nowMs: NOW, publicKeyPem: keys.publicKeyPem },
      ),
      "signature_invalid",
    );
    verifyCode(
      verifyCopySignalV2(
        { ...envelope, signature: "truncated" },
        { nowMs: NOW, publicKeyPem: keys.publicKeyPem },
      ),
      "signature_invalid",
    );
    verifyCode(
      verifyCopySignalV2(envelope, { nowMs: NOW, publicKeyPem: other.publicKeyPem }),
      "signature_invalid",
    );
    verifyCode(
      verifyCopySignalV2("{not-json", { nowMs: NOW, publicKeyPem: keys.publicKeyPem }),
      "invalid_json",
    );
    verifyCode(
      verifyCopySignalV2(
        { ...envelope, unexpected: true },
        { nowMs: NOW, publicKeyPem: keys.publicKeyPem },
      ),
      "invalid_schema",
    );
    verifyCode(
      verifyCopySignalV2(
        { ...envelope, schemaVersion: 1 },
        { nowMs: NOW, publicKeyPem: keys.publicKeyPem },
      ),
      "invalid_schema",
    );
    verifyCode(
      verifyCopySignalV2(
        { ...envelope, confidence: 1.5 },
        { nowMs: NOW, publicKeyPem: keys.publicKeyPem },
      ),
      "invalid_field",
    );
    verifyCode(
      verifyCopySignalV2(null, { nowMs: NOW, publicKeyPem: keys.publicKeyPem }),
      "invalid_schema",
    );
    verifyCode(
      verifyCopySignalV2(envelope, { nowMs: NOW, publicKeyPem: "not-a-key" }),
      "invalid_pubkey",
    );
  });

  it("rejects invalid v2 payload fields at sign time and bounds range/weight", () => {
    const keys = makeKeyPair();
    const invalidPayloads: CopySignalV2Payload[] = [
      payload({ feedId: "" }),
      payload({ seq: -1 }),
      payload({ seq: 1.5 }),
      payload({ creatorWallet: "not-a-wallet" }),
      payload({ poolAddress: "short" }),
      payload({ confidence: 1.2 }),
      payload({ range: { lowerBinId: 5, upperBinId: 1 } }),
      payload({ weight: 0 }),
      payload({ weight: 1.5 }),
      payload({ expiresAt: NOW - 1_000 }),
      payload({ observedAt: NOW + 1, expiresAt: NOW }),
    ];
    for (const invalid of invalidPayloads) {
      expect(() => signCopySignalV2(invalid, keys.privateKey)).toThrow();
    }

    const withRange = signed(keys, { range: { lowerBinId: 1, upperBinId: 1 } });
    expect(verifyCopySignalV2(withRange, { nowMs: NOW, publicKeyPem: keys.publicKeyPem }).ok).toBe(
      true,
    );
    verifyCode(
      verifyCopySignalV2(
        { ...withRange, range: { lowerBinId: 2, upperBinId: 1 } },
        { nowMs: NOW, publicKeyPem: keys.publicKeyPem },
      ),
      "invalid_field",
    );
  });

  it("rejects expired and future-skewed signals while allowing exact expiry boundary", () => {
    const keys = makeKeyPair();
    const expired = signed(keys, {
      observedAt: NOW - 120_000,
      expiresAt: NOW - 1_000,
    });
    verifyCode(
      verifyCopySignalV2(expired, { nowMs: NOW, publicKeyPem: keys.publicKeyPem }),
      "expired",
    );
    expect(
      verifyCopySignalV2(expired, {
        nowMs: expired.expiresAt,
        publicKeyPem: keys.publicKeyPem,
      }).ok,
    ).toBe(true);
    verifyCode(
      verifyCopySignalV2(expired, {
        nowMs: expired.expiresAt + 1,
        publicKeyPem: keys.publicKeyPem,
      }),
      "expired",
    );

    const future = signed(keys, {
      observedAt: NOW + 70_000,
      expiresAt: NOW + 120_000,
    });
    verifyCode(
      verifyCopySignalV2(future, { nowMs: NOW, publicKeyPem: keys.publicKeyPem }),
      "future_observed_at",
    );
    expect(
      verifyCopySignalV2(future, {
        nowMs: NOW,
        publicKeyPem: keys.publicKeyPem,
        maxFutureSkewMs: 120_000,
      }).ok,
    ).toBe(true);
  });

  it("rejects replay and out-of-order seq values per feed", () => {
    const keys = makeKeyPair();
    const guard = new CopySignalReplayGuard();
    const first = signed(keys, { seq: 1 });
    const second = signed(keys, { seq: 2 });
    const third = signed(keys, { seq: 3 });
    const otherFeed = signed(keys, { feedId: "other-feed", seq: 1 });

    const accept = (envelope: CopySignalV2Envelope) =>
      evaluateCopySignalV2(envelope, {
        nowMs: NOW,
        publicKeyPem: keys.publicKeyPem,
        replayGuard: guard,
      });
    expect(accept(first).ok).toBe(true);
    verifyCode(accept(first), "replay_or_out_of_order");
    expect(accept(second).ok).toBe(true);
    verifyCode(accept(first), "replay_or_out_of_order");
    expect(accept(third).ok).toBe(true);
    expect(guard.lastSeenSeq(FEED_ID)).toBe(3);
    expect(accept(otherFeed).ok).toBe(true);
    expect(guard.lastSeenSeq("other-feed")).toBe(1);

    verifyCode(
      verifyCopySignalV2(second, {
        nowMs: NOW,
        publicKeyPem: keys.publicKeyPem,
        lastSeenSeq: 2,
      }),
      "replay_or_out_of_order",
    );
    verifyCode(
      verifyCopySignalV2(third, {
        nowMs: NOW,
        publicKeyPem: keys.publicKeyPem,
        expectedFeedId: "different-feed",
      }),
      "feed_mismatch",
    );
    verifyCode(
      verifyCopySignalV2(third, {
        nowMs: NOW,
        publicKeyPem: keys.publicKeyPem,
        lastSeenSeq: Number.NaN,
      }),
      "invalid_options",
    );

    const fresh = new CopySignalReplayGuard();
    expect(fresh.lastSeenSeq(FEED_ID)).toBeNull();
    expect(fresh.accept(FEED_ID, -1)).toBe(false);
    expect(fresh.accept(FEED_ID, 1.5)).toBe(false);
    expect(fresh.accept(FEED_ID, 0)).toBe(true);
    expect(fresh.accept(FEED_ID, 0)).toBe(false);
    fresh.reset(FEED_ID);
    expect(fresh.lastSeenSeq(FEED_ID)).toBeNull();
  });

  it("scales weight only down within the local cap and keeps creator EXIT at confidence 1", async () => {
    const keys = makeKeyPair();
    const capped = signed(keys, { weight: 0.25 });
    const weighted = await compileFollowerCopySignalV2(capped, {
      localMaxEntrySizeUsd: 500,
      localExit: false,
      nowMs: NOW,
      feedHealthy: true,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(weighted.action).toBe("ENTER");
    expect(weighted.effectiveCapUsd).toBe(125);
    expect(weighted.maxEntrySizeUsd).toBe(125);
    expect(weighted.weight).toBe(0.25);
    expect(weighted.effectiveCapUsd).toBeLessThanOrEqual(500);
    expect(weighted.poolAddress).toBe(POOL);

    const unweighted = await compileFollowerCopySignalV2(signed(keys), {
      localCapUsd: 300,
      localExit: false,
      nowMs: NOW,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(unweighted.action).toBe("ENTER");
    expect(unweighted.effectiveCapUsd).toBe(300);
    expect(unweighted.weight).toBe(1);

    const tiny = await compileFollowerCopySignalV2(signed(keys, { weight: 0.01 }), {
      maxEntrySizeUsd: 500,
      localExit: false,
      nowMs: NOW,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(tiny.effectiveCapUsd).toBeLessThanOrEqual(500);
    expect(tiny.effectiveCapUsd).toBeCloseTo(5);

    const creatorExit = signed(keys, { action: "EXIT", confidence: 0.05 });
    const exitCandidate = await compileFollowerCopySignalV2(creatorExit, {
      localMaxEntrySizeUsd: 500,
      localExit: false,
      nowMs: NOW,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(exitCandidate.action).toBe("EXIT");
    expect(exitCandidate.confidence).toBe(1);
    expect(exitCandidate.localExitSovereign).toBe(false);
  });

  it("keeps follower local EXIT sovereign and fails OPEN on bad or stale signals", async () => {
    const keys = makeKeyPair();
    const enter = signed(keys, { action: "ENTER", weight: 0.5 });
    const hold = signed(keys, { action: "HOLD" });
    const rebalance = signed(keys, { action: "REBALANCE" });
    const context = {
      localMaxEntrySizeUsd: 500,
      localExit: true,
      nowMs: NOW,
      feedHealthy: true,
      publicKeyPem: keys.publicKeyPem,
    };
    for (const signal of [enter, hold, rebalance]) {
      const compiled = await compileFollowerCopySignalV2(signal, context);
      expect(compiled.action).toBe("EXIT");
      expect(compiled.confidence).toBe(1);
      expect(compiled.localExitSovereign).toBe(true);
    }
    const sovereignOnNull = await compileFollowerCopySignalV2(null, context);
    expect(sovereignOnNull.action).toBe("EXIT");
    expect(sovereignOnNull.localExitSovereign).toBe(true);

    const normalContext = {
      localMaxEntrySizeUsd: 500,
      localExit: false,
      nowMs: NOW,
      publicKeyPem: keys.publicKeyPem,
    };
    const noSignal = await compileFollowerCopySignalV2(null, normalContext);
    expect(noSignal.action).toBeNull();
    expect(noSignal.confidence).toBe(0);
    expect(noSignal.poolAddress).toBeNull();

    const failedVerdict: CopySignalV2Verdict = {
      ok: false,
      code: "expired",
      reason: "expired",
    };
    expect((await compileFollowerCopySignalV2(failedVerdict, normalContext)).action).toBeNull();

    const forged: CopySignalV2Envelope = { ...enter, confidence: 0.99 };
    const forgedResult = await compileFollowerCopySignalV2(forged, {
      ...normalContext,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(forgedResult.action).toBeNull();

    const expired = signed(keys, {
      observedAt: NOW - 120_000,
      expiresAt: NOW - 1_000,
    });
    expect(
      (await compileFollowerCopySignalV2(expired, { ...normalContext, nowMs: NOW })).action,
    ).toBeNull();
    expect(
      (await compileFollowerCopySignalV2(enter, { ...normalContext, feedHealthy: false })).action,
    ).toBeNull();
    expect(
      (await compileFollowerCopySignalV2(enter, { ...normalContext, localMaxEntrySizeUsd: 0 }))
        .action,
    ).toBeNull();
    const holdWithoutCap = await compileFollowerCopySignalV2(hold, {
      localExit: false,
      nowMs: NOW,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(holdWithoutCap.action).toBe("HOLD");
  });

  it("fails open when a raw envelope lacks verification context while still accepting pre-verified verdicts", async () => {
    const keys = makeKeyPair();
    const valid = signed(keys, { weight: 0.5 });
    const forged: CopySignalV2Envelope = { ...valid, confidence: 0.99 };
    const expired = signed(keys, {
      observedAt: NOW - 120_000,
      expiresAt: NOW - 1_000,
    });

    const forgedWithoutKey = await compileFollowerCopySignalV2(forged, {
      localMaxEntrySizeUsd: 500,
      localExit: false,
      nowMs: NOW,
    });
    expect(forgedWithoutKey.action).toBeNull();
    expect(forgedWithoutKey.effectiveCapUsd).toBe(0);
    expect(forgedWithoutKey.reason).toContain("verification context required");

    const expiredWithoutNow = await compileFollowerCopySignalV2(expired, {
      localMaxEntrySizeUsd: 500,
      localExit: false,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(expiredWithoutNow.action).toBeNull();
    expect(expiredWithoutNow.effectiveCapUsd).toBe(0);
    expect(expiredWithoutNow.reason).toContain("verification context required");

    const validWithoutContext = await compileFollowerCopySignalV2(valid, {
      localMaxEntrySizeUsd: 500,
      localExit: false,
      nowMs: NOW,
    });
    expect(validWithoutContext.action).toBeNull();

    const preverified = verifyCopySignalV2(valid, {
      nowMs: NOW,
      publicKeyPem: keys.publicKeyPem,
    });
    expect(preverified.ok).toBe(true);
    const compiledVerified = await compileFollowerCopySignalV2(preverified, {
      localMaxEntrySizeUsd: 400,
      localExit: false,
    });
    expect(compiledVerified.action).toBe("ENTER");
    expect(compiledVerified.effectiveCapUsd).toBe(200);

    const compiledExpiredVerified = await compileFollowerCopySignalV2(
      { ok: true, envelope: expired },
      { localMaxEntrySizeUsd: 400, localExit: false, nowMs: NOW },
    );
    expect(compiledExpiredVerified.action).toBeNull();
  });

  it("accepts v2 envelopes additively on the v1 feed without breaking v1 validation", () => {
    const keys = makeKeyPair();
    const state: FeedState = { observations: [] };
    const options: FeedOptions = {
      token: "feed-token",
      retentionMs: 3_600_000,
      maxEntries: 50,
      staleMs: 60_000,
      now: () => NOW,
      v2: {
        trustedCreatorPubkeyPem: keys.publicKeyPem,
        replayGuard: new CopySignalReplayGuard(),
      },
    };
    const v2Envelope = signed(keys, { seq: 1 });
    const postV2 = route(state, options, {
      method: "POST",
      path: "/signals",
      body: JSON.stringify(v2Envelope),
    });
    expect(postV2.status).toBe(202);
    expect(state.v2Envelopes).toHaveLength(1);

    const replay = route(state, options, {
      method: "POST",
      path: "/signals",
      body: JSON.stringify(v2Envelope),
    });
    expect(replay.status).toBe(400);

    const v1Observation = {
      wallet: WALLET,
      poolAddress: POOL,
      action: "ENTER" as const,
      confidence: 0.8,
      observedAt: NOW,
    };
    const postV1 = route(state, options, {
      method: "POST",
      path: "/signals",
      body: JSON.stringify(v1Observation),
    });
    expect(postV1.status).toBe(202);
    expect(validateObservation(JSON.stringify({ ...v1Observation, action: "EXIT" })).ok).toBe(
      false,
    );

    const listed = route(state, options, { method: "GET", path: "/signals", body: "" });
    expect(listed.status).toBe(200);
    const listedBody = listed.body;
    if ("signals" in listedBody && Array.isArray(listedBody.signals)) {
      expect(listedBody.signals).toHaveLength(1);
    }
    if ("v2Signals" in listedBody) {
      expect(listedBody.v2Signals).toHaveLength(1);
    }
    const health = route(state, options, { method: "GET", path: "/health", body: "" });
    expect(health.status).toBe(200);
    if ("signals" in health.body) expect(health.body.signals).toBe(2);

    const withoutV2: FeedOptions = {
      token: "feed-token",
      retentionMs: 3_600_000,
      maxEntries: 50,
      staleMs: 60_000,
      now: () => NOW,
    };
    const rejected = route({ observations: [] }, withoutV2, {
      method: "POST",
      path: "/signals",
      body: JSON.stringify(signed(keys, { seq: 2 })),
    });
    expect(rejected.status).toBe(400);
  });

  it("rejects valid creator-signed envelopes for a different feedId when expectedFeedId is configured", () => {
    const keys = makeKeyPair();
    const guard = new CopySignalReplayGuard();
    const state: FeedState = { observations: [] };
    const options: FeedOptions = {
      token: "feed-token",
      retentionMs: 3_600_000,
      maxEntries: 50,
      staleMs: 60_000,
      now: () => NOW,
      v2: {
        trustedCreatorPubkeyPem: keys.publicKeyPem,
        replayGuard: guard,
        expectedFeedId: FEED_ID,
      },
    };
    const wrongFeed = signed(keys, { feedId: "different-feed", seq: 1 });
    const rejected = route(state, options, {
      method: "POST",
      path: "/signals",
      body: JSON.stringify(wrongFeed),
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body).toEqual({ ok: false, reason: expect.stringContaining("feedId") });
    expect(guard.lastSeenSeq("different-feed")).toBeNull();
    expect(state.v2Envelopes ?? []).toHaveLength(0);

    const accepted = route(state, options, {
      method: "POST",
      path: "/signals",
      body: JSON.stringify(signed(keys, { seq: 1 })),
    });
    expect(accepted.status).toBe(202);
    expect(guard.lastSeenSeq(FEED_ID)).toBe(1);
    expect(state.v2Envelopes).toHaveLength(1);
  });

  it("retains future-skewed v2 envelopes within the accepted skew window on POST and GET", () => {
    const keys = makeKeyPair();
    const state: FeedState = { observations: [] };
    const options: FeedOptions = {
      token: "feed-token",
      retentionMs: 3_600_000,
      maxEntries: 50,
      staleMs: 60_000,
      now: () => NOW,
      v2: {
        trustedCreatorPubkeyPem: keys.publicKeyPem,
        replayGuard: new CopySignalReplayGuard(),
      },
    };
    const future = signed(keys, {
      seq: 1,
      observedAt: NOW + 1_000,
      expiresAt: NOW + 60_000,
    });
    const post = route(state, options, {
      method: "POST",
      path: "/signals",
      body: JSON.stringify(future),
    });
    expect(post.status).toBe(202);
    expect(state.v2Envelopes).toHaveLength(1);

    const get = route(state, options, { method: "GET", path: "/signals", body: "" });
    expect(get.status).toBe(200);
    const v2Signals = "v2Signals" in get.body ? get.body.v2Signals : undefined;
    expect(v2Signals).toHaveLength(1);
    expect(v2Signals?.[0]?.seq).toBe(1);
    expect(v2Signals?.[0]?.observedAt).toBe(NOW + 1_000);

    const health = route(state, options, { method: "GET", path: "/health", body: "" });
    expect(health.status).toBe(200);
    // SAFETY: the /health route always returns its HealthVerdict body.
    const verdict = health.body as {
      readonly ok: boolean;
      readonly ageMs: number | null;
    };
    expect(verdict.ok).toBe(true);
    expect(verdict.ageMs).toBe(0);
  });

  it("keeps the newest v2 envelopes by observedAt when maxEntries truncates", () => {
    const keys = makeKeyPair();
    const older = signed(keys, { seq: 1, observedAt: NOW - 5_000 });
    const newest = signed(keys, { seq: 2, observedAt: NOW });
    const kept = pruneV2Envelopes([newest, older], NOW, 60_000, 1);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.seq).toBe(2);
  });

  it("uses the configured maxFutureSkewMs for feed retention maintenance", () => {
    const keys = makeKeyPair();
    const state: FeedState = { observations: [] };
    const options: FeedOptions = {
      token: "feed-token",
      retentionMs: 3_600_000,
      maxEntries: 50,
      staleMs: 60_000,
      now: () => NOW,
      v2: {
        trustedCreatorPubkeyPem: keys.publicKeyPem,
        replayGuard: new CopySignalReplayGuard(),
        maxFutureSkewMs: 120_000,
      },
    };
    const future = signed(keys, {
      seq: 1,
      observedAt: NOW + 70_000,
      expiresAt: NOW + 180_000,
    });
    const post = route(state, options, {
      method: "POST",
      path: "/signals",
      body: JSON.stringify(future),
    });
    expect(post.status).toBe(202);
    const get = route(state, options, { method: "GET", path: "/signals", body: "" });
    const v2Signals = "v2Signals" in get.body ? get.body.v2Signals : undefined;
    expect(v2Signals).toHaveLength(1);
    expect(v2Signals?.[0]?.observedAt).toBe(NOW + 70_000);
  });

  it("prunes both v1 observations and v2 envelopes on route maintenance", () => {
    const keys = makeKeyPair();
    const state: FeedState = {
      observations: [
        {
          wallet: WALLET,
          poolAddress: POOL,
          action: "ENTER",
          confidence: 0.5,
          observedAt: NOW - 7_200_000,
        },
      ],
      v2Envelopes: [
        signed(keys, { seq: 1, observedAt: NOW - 7_200_000, expiresAt: NOW - 3_600_000 }),
        signed(keys, { seq: 2 }),
      ],
    };
    const options: FeedOptions = {
      token: "feed-token",
      retentionMs: 3_600_000,
      maxEntries: 50,
      staleMs: 60_000,
      now: () => NOW,
    };
    const listed = route(state, options, { method: "GET", path: "/signals", body: "" });
    expect(listed.status).toBe(200);
    expect(state.observations).toHaveLength(0);
    expect(state.v2Envelopes).toHaveLength(1);
    expect(state.v2Envelopes?.[0]?.seq).toBe(2);
  });

  it("signs, verifies, and compiles through local copy-feed CLI modes", () => {
    const keys = makeKeyPair();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-copy-signal-v2-cli-"));
    tmpRoots.push(root);
    const privatePath = path.join(root, "creator.key");
    const publicPath = path.join(root, "creator.pub.pem");
    const payloadPath = path.join(root, "payload.json");
    const envelopePath = path.join(root, "envelope.json");
    const tamperedPath = path.join(root, "tampered.json");
    fs.writeFileSync(privatePath, keys.privateKeyPem, { mode: 0o600 });
    fs.writeFileSync(publicPath, keys.publicKeyPem);
    fs.writeFileSync(
      payloadPath,
      JSON.stringify(
        payload({ seq: 7, weight: 0.5, observedAt: NOW - 1_000, expiresAt: NOW + 60_000 }),
        null,
        2,
      ),
    );
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      NO_COLOR: "1",
      HOME: root,
      PRISM_INSTALL_DIR: path.join(root, "install"),
      PRISM_CONFIG_DIR: path.join(root, "config"),
      PRISM_DATA_DIR: path.join(root, "data"),
    })) {
      if (value !== undefined) env[key] = value;
    }
    const runCli = (args: string[]) =>
      Bun.spawnSync([process.execPath, CLI, "copy-feed", ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });

    const signRun = runCli(["--sign-signal", payloadPath, "--sign-key-file", privatePath]);
    expect(signRun.exitCode).toBe(0);
    const signedStdout = new TextDecoder().decode(signRun.stdout);
    const envelope = parseCliJson<CopySignalV2Envelope>(signedStdout);
    expect(envelope.seq).toBe(7);
    expect(envelope.weight).toBe(0.5);
    fs.writeFileSync(envelopePath, JSON.stringify(envelope, null, 2));

    const verifyRun = runCli([
      "--verify-signal",
      envelopePath,
      "--creator-pubkey-file",
      publicPath,
      "--now-ms",
      String(NOW),
    ]);
    expect(verifyRun.exitCode).toBe(0);
    const verdict = parseCliJson<CopySignalV2Verdict>(new TextDecoder().decode(verifyRun.stdout));
    expect(verdict.ok).toBe(true);

    fs.writeFileSync(tamperedPath, JSON.stringify({ ...envelope, confidence: 0.99 }, null, 2));
    const tamperedRun = runCli([
      "--verify-signal",
      tamperedPath,
      "--creator-pubkey-file",
      publicPath,
      "--now-ms",
      String(NOW),
    ]);
    expect(tamperedRun.exitCode).toBe(1);
    const tamperedVerdict = parseCliJson<CopySignalV2Verdict>(
      new TextDecoder().decode(tamperedRun.stdout),
    );
    expect(tamperedVerdict.ok).toBe(false);

    const compileRun = runCli([
      "--compile-signal",
      envelopePath,
      "--creator-pubkey-file",
      publicPath,
      "--local-max-entry-size-usd",
      "400",
      "--now-ms",
      String(NOW),
    ]);
    expect(compileRun.exitCode).toBe(0);
    const compileStdout = new TextDecoder().decode(compileRun.stdout);
    const compiled = parseCliJson<{
      verified: boolean;
      candidate: { action: string | null; effectiveCapUsd: number; weight: number };
    }>(compileStdout);
    expect(compiled.verified).toBe(true);
    expect(compiled.candidate.action).toBe("ENTER");
    expect(compiled.candidate.effectiveCapUsd).toBe(200);
    expect(compiled.candidate.weight).toBe(0.5);

    const localExitRun = runCli([
      "--compile-signal",
      envelopePath,
      "--creator-pubkey-file",
      publicPath,
      "--local-max-entry-size-usd",
      "400",
      "--local-exit",
      "--now-ms",
      String(NOW),
    ]);
    expect(localExitRun.exitCode).toBe(0);
    const localExitStdout = new TextDecoder().decode(localExitRun.stdout);
    const localExit = parseCliJson<{
      candidate: { action: string; confidence: number; localExitSovereign: boolean };
    }>(localExitStdout);
    expect(localExit.candidate.action).toBe("EXIT");
    expect(localExit.candidate.confidence).toBe(1);
    expect(localExit.candidate.localExitSovereign).toBe(true);

    const mismatchVerifyRun = runCli([
      "--verify-signal",
      envelopePath,
      "--creator-pubkey-file",
      publicPath,
      "--feed-id",
      "wrong-feed",
      "--now-ms",
      String(NOW),
    ]);
    expect(mismatchVerifyRun.exitCode).toBe(1);
    verifyCode(
      parseCliJson<CopySignalV2Verdict>(new TextDecoder().decode(mismatchVerifyRun.stdout)),
      "feed_mismatch",
    );

    const mismatchCompileRun = runCli([
      "--compile-signal",
      envelopePath,
      "--creator-pubkey-file",
      publicPath,
      "--local-max-entry-size-usd",
      "400",
      "--feed-id",
      "wrong-feed",
      "--now-ms",
      String(NOW),
    ]);
    expect(mismatchCompileRun.exitCode).toBe(1);
    const mismatchCompiled = parseCliJson<{
      verified: boolean;
      verdict: CopySignalV2Verdict;
      candidate: { action: string | null; effectiveCapUsd: number };
    }>(new TextDecoder().decode(mismatchCompileRun.stdout));
    expect(mismatchCompiled.verified).toBe(false);
    verifyCode(mismatchCompiled.verdict, "feed_mismatch");
    expect(mismatchCompiled.candidate.action).toBeNull();
    expect(mismatchCompiled.candidate.effectiveCapUsd).toBe(0);

    const matchingFeedCompileRun = runCli([
      "--compile-signal",
      envelopePath,
      "--creator-pubkey-file",
      publicPath,
      "--local-max-entry-size-usd",
      "400",
      "--feed-id",
      FEED_ID,
      "--now-ms",
      String(NOW),
    ]);
    expect(matchingFeedCompileRun.exitCode).toBe(0);
    expect(
      parseCliJson<{ verified: boolean }>(new TextDecoder().decode(matchingFeedCompileRun.stdout))
        .verified,
    ).toBe(true);

    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(ARTIFACT_DIR, "copy-signal-v2-cli.json"),
      JSON.stringify(
        {
          verified: verdict.ok,
          compiled: compiled.candidate,
          localExit: localExit.candidate,
        },
        null,
        2,
      ),
    );
  });
});
