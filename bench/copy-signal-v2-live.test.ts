/**
 * Live copy-signal v2 consumption (`CopySignalLive`): the feed serves signed
 * v2 envelopes under `v2Signals`; the consumer must verify them against the
 * pinned creator/feed keys from config before anything trusts them.
 *
 * Covers: any-of pinned-key verification, feedId binding, creator-wallet
 * allowlist binding (without poisoning the replay window), expiry and
 * future-skew rejection, fail-closed cap-zero with an explicit reason when
 * trust or replay persistence is unavailable, in-process and cross-restart
 * (persisted) replay rejection, ENTER weight clamping the explicit size
 * DOWN only, and creator EXIT as a hint that never overrides local EXIT.
 */
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { applyCopySignalV2ToDecision, CopySignalLive } from "../engine/copy-trading-signals.js";
import {
  COPY_SIGNAL_V2_SCHEMA_VERSION,
  parseCopySignalV2PublicKeyList,
  signCopySignalV2,
  type CopySignalV2Envelope,
  type CopySignalV2Payload,
} from "../engine/copy-signal-v2.js";
import { CopySignalService, DbService } from "../engine/services.js";
import { DbLive } from "../engine/db-service.js";
import { ConfigService } from "../engine/config-service.js";
import { defaultAppConfig } from "./helpers.js";
import type { CopySignalResult } from "../engine/contracts/market-and-external.js";
import type { AgentDecision } from "../engine/types.js";

const NOW = 1_800_000_000_000;
const POOL = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYsLVL9zYtAWWM";
const CREATOR_WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const STRANGER_WALLET = "11111111111111111111111111111111";
const FEED_ID = "sol-runner-feed";

interface KeyMaterial {
  readonly privateKey: KeyObject;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly rawPublicKeyHex: string;
  readonly rawPublicKeyBase64: string;
}

function makeKeyPair(): KeyMaterial {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  const raw = der.subarray(der.length - 32);
  return {
    privateKey: pair.privateKey,
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    rawPublicKeyHex: Buffer.from(raw).toString("hex"),
    rawPublicKeyBase64: Buffer.from(raw).toString("base64"),
  };
}

function payload(overrides: Partial<CopySignalV2Payload> = {}): CopySignalV2Payload {
  return {
    schemaVersion: COPY_SIGNAL_V2_SCHEMA_VERSION,
    feedId: FEED_ID,
    seq: 1,
    creatorHandle: "@alice",
    creatorWallet: CREATOR_WALLET,
    poolAddress: POOL,
    action: "ENTER",
    confidence: 0.8,
    observedAt: NOW - 1_000,
    expiresAt: NOW + 600_000,
    ...overrides,
  };
}

function signed(
  keys: KeyMaterial,
  overrides: Partial<CopySignalV2Payload> = {},
): CopySignalV2Envelope {
  return signCopySignalV2(payload(overrides), keys.privateKey);
}

type FetchImpl = (...args: Parameters<typeof fetch>) => Promise<Response>;

function jsonFetch<T>(payloadValue: T): FetchImpl {
  return async () => new Response(JSON.stringify(payloadValue), { status: 200 });
}

interface RunOptions {
  readonly withDb?: boolean;
  readonly dbPath?: string;
}

/**
 * One service instance (shared cache/replay closure) driven through a
 * sequence of getBoost calls inside a single Effect run.
 */
async function runBoosts(
  fetchImpl: FetchImpl,
  calls: ReadonlyArray<{ readonly pool: string; readonly now: number }>,
  configOverrides: Parameters<typeof defaultAppConfig>[0] = {},
  options: RunOptions = {},
  config?: ReturnType<typeof defaultAppConfig>,
) {
  const fetchMock = vi.fn(fetchImpl);
  vi.stubGlobal("fetch", fetchMock);
  const cfg =
    config ??
    defaultAppConfig({
      copySignalsEnabled: true,
      copySignalsEndpoint: "https://feed.example.com/signals",
      copySignalsToken: "feed-token",
      copySignalWallets: [CREATOR_WALLET],
      copySignalsStaleMs: 900_000,
      copySignalsMaxBoost: 0.05,
      ...configOverrides,
    });
  const configLayer = Layer.succeed(ConfigService, cfg);
  const deps =
    options.withDb === false
      ? configLayer
      : Layer.merge(configLayer, DbLive(options.dbPath ?? ":memory:"));
  const layer = Layer.provide(CopySignalLive, deps);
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
  return { results, fetchCount: () => fetchMock.mock.calls.length, config: cfg };
}

function trustedConfig(keys: KeyMaterial, extra: Parameters<typeof defaultAppConfig>[0] = {}) {
  return {
    copySignalsV2Pubkeys: [keys.publicKeyPem],
    copySignalsV2FeedId: FEED_ID,
    ...extra,
  } satisfies Parameters<typeof defaultAppConfig>[0];
}

const tmpRoots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("live copy-signal v2 verification", () => {
  it("verifies a pinned-key ENTER envelope and scales the local cap down by weight", async () => {
    const keys = makeKeyPair();
    const envelope = signed(keys, { weight: 0.5 });
    const { results } = await runBoosts(
      jsonFetch({ signals: [], v2Signals: [envelope] }),
      [{ pool: POOL, now: NOW }],
      trustedConfig(keys),
    );
    const result = results[0]!;
    expect(result.v2?.action).toBe("ENTER");
    expect(result.v2?.weight).toBe(0.5);
    // Local cap is the defaultAppConfig MAX_ENTRY_SIZE_USD fixture (500).
    expect(result.v2?.effectiveCapUsd).toBe(250);
    expect(result.v2?.seq).toBe(1);
    expect(result.v2?.creatorWallet).toBe(CREATOR_WALLET);
    expect(result.v2?.rejected).toBe(0);
    expect(result.boost).toBe(0.05);
    expect(result.wallets).toEqual([CREATOR_WALLET]);

    const big: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.7,
      reasoning: "base",
      positionSizeUsd: 400,
    };
    const clamped = applyCopySignalV2ToDecision(big, result);
    expect(clamped.positionSizeUsd).toBe(250);
    expect(clamped.reasoning).toContain("scaled entry");

    const small = { ...big, positionSizeUsd: 100 };
    expect(applyCopySignalV2ToDecision(small, result)).toBe(small);

    const hold: AgentDecision = {
      action: "HOLD",
      poolAddress: POOL,
      confidence: 0.7,
      reasoning: "base",
    };
    expect(applyCopySignalV2ToDecision(hold, result)).toBe(hold);
  });

  it("accepts an envelope signed by any one of several pinned keys", async () => {
    const keys = makeKeyPair();
    const other = makeKeyPair();
    const envelope = signed(keys, { seq: 3 });
    const { results } = await runBoosts(
      jsonFetch({ signals: [], v2Signals: [envelope] }),
      [{ pool: POOL, now: NOW }],
      trustedConfig(keys, { copySignalsV2Pubkeys: [other.publicKeyPem, keys.publicKeyPem] }),
    );
    expect(results[0]?.v2?.action).toBe("ENTER");
    expect(results[0]?.v2?.rejected).toBe(0);
  });

  it("rejects a tampered envelope fail-closed with cap zero and a reason", async () => {
    const keys = makeKeyPair();
    const tampered = { ...signed(keys), confidence: 0.99 };
    const { results } = await runBoosts(
      jsonFetch({ signals: [], v2Signals: [tampered] }),
      [{ pool: POOL, now: NOW }],
      trustedConfig(keys),
    );
    const result = results[0]!;
    expect(result.v2?.action).toBeNull();
    expect(result.v2?.effectiveCapUsd).toBe(0);
    expect(result.v2?.weight).toBe(0);
    expect(result.v2?.rejectionCode).toBe("signature_invalid");
    expect(result.v2?.reason).toContain("rejected");
    expect(result.boost).toBe(0);
    expect(result.wallets).toEqual([]);
    const decision: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.7,
      reasoning: "base",
      positionSizeUsd: 400,
    };
    expect(applyCopySignalV2ToDecision(decision, result)).toBe(decision);
  });

  it("rejects envelopes for another feedId, expired envelopes, and future-skewed envelopes", async () => {
    const keys = makeKeyPair();
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly envelope: CopySignalV2Envelope;
      readonly code: string;
    }> = [
      {
        name: "wrong feedId",
        envelope: signed(keys, { feedId: "other-feed" }),
        code: "feed_mismatch",
      },
      {
        name: "expired",
        envelope: signed(keys, { observedAt: NOW - 120_000, expiresAt: NOW - 1_000 }),
        code: "expired",
      },
      {
        name: "future-skewed beyond 60s",
        envelope: signed(keys, { observedAt: NOW + 70_000, expiresAt: NOW + 180_000 }),
        code: "future_observed_at",
      },
    ];
    for (const testCase of cases) {
      const { results } = await runBoosts(
        jsonFetch({ signals: [], v2Signals: [testCase.envelope] }),
        [{ pool: POOL, now: NOW }],
        trustedConfig(keys),
      );
      expect(results[0]?.v2?.action, testCase.name).toBeNull();
      expect(results[0]?.v2?.effectiveCapUsd, testCase.name).toBe(0);
      expect(results[0]?.v2?.rejectionCode, testCase.name).toBe(testCase.code);
      expect(results[0]?.boost, testCase.name).toBe(0);
    }
  });

  it("rejects every v2 envelope fail-closed when trust is not pinned", async () => {
    const keys = makeKeyPair();
    const envelope = signed(keys);
    const { results } = await runBoosts(
      jsonFetch({ signals: [], v2Signals: [envelope] }),
      [{ pool: POOL, now: NOW }],
      {},
    );
    expect(results[0]?.v2?.action).toBeNull();
    expect(results[0]?.v2?.effectiveCapUsd).toBe(0);
    expect(results[0]?.v2?.rejectionCode).toBe("unconfigured_pubkeys");
    expect(results[0]?.v2?.reason).toContain("rejected");
    expect(results[0]?.boost).toBe(0);
  });

  it("rejects every v2 envelope fail-closed when replay persistence is unavailable", async () => {
    const keys = makeKeyPair();
    const envelope = signed(keys);
    const { results } = await runBoosts(
      jsonFetch({ signals: [], v2Signals: [envelope] }),
      [{ pool: POOL, now: NOW }],
      trustedConfig(keys),
      { withDb: false },
    );
    expect(results[0]?.v2?.action).toBeNull();
    expect(results[0]?.v2?.rejectionCode).toBe("replay_persistence_unavailable");
    expect(results[0]?.v2?.effectiveCapUsd).toBe(0);
  });

  it("rejects a non-allowlisted creator wallet without poisoning the replay window", async () => {
    const keys = makeKeyPair();
    const envelope = signed(keys, { creatorWallet: STRANGER_WALLET });
    const config = defaultAppConfig({
      copySignalsEnabled: true,
      copySignalsEndpoint: "https://feed.example.com/signals",
      copySignalsToken: "feed-token",
      copySignalWallets: [CREATOR_WALLET],
      copySignalsStaleMs: 900_000,
      copySignalsMaxBoost: 0.05,
      ...trustedConfig(keys),
    });
    const payload = { signals: [], v2Signals: [envelope] };
    const first = await runBoosts(jsonFetch(payload), [{ pool: POOL, now: NOW }], {}, {}, config);
    expect(first.results[0]?.v2?.rejectionCode).toBe("creator_wallet_not_allowlisted");
    expect(first.results[0]?.v2?.action).toBeNull();

    // Allowlisting the creator (hot-reload style mutation) must let the same
    // seq through: the rejected envelope never advanced the replay guard.
    Object.assign(config, { copySignalWallets: [STRANGER_WALLET] });
    const second = await runBoosts(jsonFetch(payload), [{ pool: POOL, now: NOW }], {}, {}, config);
    expect(second.results[0]?.v2?.action).toBe("ENTER");
    expect(second.results[0]?.v2?.creatorWallet).toBe(STRANGER_WALLET);
  });

  it("rejects a replayed seq on refetch within one process", async () => {
    const keys = makeKeyPair();
    const envelope = signed(keys, { seq: 7 });
    const { results } = await runBoosts(
      jsonFetch({ signals: [], v2Signals: [envelope] }),
      [
        { pool: POOL, now: NOW },
        { pool: POOL, now: NOW + 60_000 },
      ],
      trustedConfig(keys, { copySignalsStaleMs: 60_000 }),
    );
    expect(results[0]?.v2?.action).toBe("ENTER");
    expect(results[1]?.v2?.action).toBeNull();
    expect(results[1]?.v2?.rejectionCode).toBe("replay_or_out_of_order");
    expect(results[1]?.boost).toBe(0);
  });

  it("persists the replay high-water mark so a restarted consumer still rejects replays", async () => {
    const keys = makeKeyPair();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-copy-v2-live-"));
    tmpRoots.push(root);
    const dbPath = path.join(root, "copy.db");
    const envelope = signed(keys, { seq: 1 });
    const fetchImpl = jsonFetch({ signals: [], v2Signals: [envelope] });

    const first = await runBoosts(fetchImpl, [{ pool: POOL, now: NOW }], trustedConfig(keys), {
      dbPath,
    });
    expect(first.results[0]?.v2?.action).toBe("ENTER");

    const stored = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* db.getMetadata(`copy_signal_v2_last_seq:${FEED_ID}`);
      }).pipe(Effect.provide(DbLive(dbPath))),
    );
    expect(stored).toBe("1");

    // Fresh service instance over the same DB file (a restart): the same
    // envelope must now be rejected as a replay, cap zero.
    const second = await runBoosts(fetchImpl, [{ pool: POOL, now: NOW }], trustedConfig(keys), {
      dbPath,
    });
    expect(second.results[0]?.v2?.action).toBeNull();
    expect(second.results[0]?.v2?.rejectionCode).toBe("replay_or_out_of_order");
    expect(second.results[0]?.v2?.effectiveCapUsd).toBe(0);
    expect(second.results[0]?.boost).toBe(0);
  });

  it("surfaces creator EXIT as a hint that never overrides a local decision", async () => {
    const keys = makeKeyPair();
    const envelope = signed(keys, { action: "EXIT", confidence: 0.05 });
    const { results } = await runBoosts(
      jsonFetch({ signals: [], v2Signals: [envelope] }),
      [{ pool: POOL, now: NOW }],
      trustedConfig(keys),
    );
    const result = results[0]!;
    expect(result.v2?.action).toBe("EXIT");
    expect(result.v2?.creatorExitHint).toBe(true);
    expect(result.v2?.effectiveCapUsd).toBe(0);
    // Creator EXIT never boosts and never enters the wallet boost set.
    expect(result.boost).toBe(0);
    expect(result.wallets).toEqual([]);

    const localExit: AgentDecision = {
      action: "EXIT",
      poolAddress: POOL,
      confidence: 0.9,
      reasoning: "local exit",
    };
    // Local EXIT sovereignty: returned byte-identical.
    expect(applyCopySignalV2ToDecision(localExit, result)).toBe(localExit);

    const localEnter: AgentDecision = {
      action: "ENTER",
      poolAddress: POOL,
      confidence: 0.7,
      reasoning: "base",
      positionSizeUsd: 300,
    };
    const hinted = applyCopySignalV2ToDecision(localEnter, result);
    expect(hinted.action).toBe("ENTER");
    expect(hinted.positionSizeUsd).toBe(300);
    expect(hinted.reasoning).toContain("creator EXIT hint");
    expect(hinted.reasoning).toContain("local decision unchanged");
  });

  it("keeps the v1-only result shape unchanged when the feed carries no v2Signals", async () => {
    const keys = makeKeyPair();
    const { results } = await runBoosts(
      jsonFetch({ signals: [] }),
      [{ pool: POOL, now: NOW }],
      trustedConfig(keys),
    );
    expect(results[0]).toEqual({ boost: 0, wallets: [], ignored: 0 });
    expect(results[0]?.v2).toBeUndefined();
  });
});

describe("parseCopySignalV2PublicKeyList", () => {
  it("normalizes PEM (with literal \\n escapes), raw hex, and raw base64 keys", () => {
    const keys = makeKeyPair();
    const fromPem = parseCopySignalV2PublicKeyList(keys.publicKeyPem.replace(/\n/g, "\\n"));
    expect(fromPem.ok).toBe(true);
    const fromHex = parseCopySignalV2PublicKeyList(keys.rawPublicKeyHex);
    expect(fromHex.ok).toBe(true);
    const fromBase64 = parseCopySignalV2PublicKeyList(keys.rawPublicKeyBase64);
    expect(fromBase64.ok).toBe(true);
    if (fromPem.ok && fromHex.ok && fromBase64.ok) {
      expect(fromHex.publicKeys).toEqual(fromPem.publicKeys);
      expect(fromBase64.publicKeys).toEqual(fromPem.publicKeys);
      expect(fromPem.publicKeys[0]).toContain("BEGIN PUBLIC KEY");
    }
    const multi = parseCopySignalV2PublicKeyList(
      `${keys.rawPublicKeyHex}, ${keys.rawPublicKeyHex}`,
    );
    expect(multi.ok).toBe(true);
    if (multi.ok) expect(multi.publicKeys).toHaveLength(1);
    expect(parseCopySignalV2PublicKeyList("")).toEqual({ ok: true, publicKeys: [] });
  });

  it("rejects garbage entries and private keys", () => {
    const keys = makeKeyPair();
    expect(parseCopySignalV2PublicKeyList("not-a-key!!").ok).toBe(false);
    expect(parseCopySignalV2PublicKeyList(keys.privateKeyPem).ok).toBe(false);
    expect(parseCopySignalV2PublicKeyList(`${keys.rawPublicKeyHex},garbage!!`).ok).toBe(false);
  });
});
