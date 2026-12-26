// oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- test-side fixture builders: the synthetic service doubles and the key-order scrambler have no domain type to parse into; they exist to exercise the production boundary, not to consume it.
/**
 * Record-and-replay determinism gate for one scan cycle.
 *
 * The point of the harness is that a cycle captured on one machine reproduces
 * offline, so this suite pins both directions of that claim:
 *
 *   - replaying the same fixture twice produces a byte-identical trace
 *   - a semantically neutral change (re-serialized fixture, different key order)
 *     does NOT move the trace — otherwise "it matched" would mean nothing
 *   - a real gate change (MIN_FEE_IL_RATIO) DOES move it, and says where
 *   - replay answers from the fixture alone (the capture source is poisoned
 *     after capture and the replay still matches)
 *   - credentials never reach a fixture
 *
 * The capture source here is a synthetic pool/bin-array provider rather than a
 * chain RPC endpoint, so the suite runs offline; the boundary it exercises is
 * the same one `prism capture-cycle` records from a live adapter.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { createDatabase } from "../engine/db.js";
import { assertNoSourceCollision, captureCycle } from "../engine/replay/capture.js";
import {
  AdapterError,
  BlacklistError,
  PositionEnterError,
  positionEnterErrorFrom,
} from "../engine/errors.js";
import {
  recordingBoundary,
  replayingBoundary,
  type BoundarySink,
} from "../engine/replay/boundary.js";
import { captureErrorFields } from "../engine/replay/errors.js";
import { installNetworkSeam } from "../engine/replay/network.js";
import { removeDatabaseFiles } from "../engine/replay/sqlite-sidecars.js";
import { runOneCycle } from "../engine/replay/cycle-run.js";
import { dumpSeed, resetMetadataCache, seedMetadataCache } from "../engine/replay/seed.js";
import {
  findCredentialText,
  parseFixture,
  REDACTION_PLACEHOLDER,
  serializeFixture,
  traceDigest,
  traceText,
  type CycleFixture,
  type NetworkRecording,
} from "../engine/replay/cycle-fixture.js";
import type { BoundaryServices } from "../engine/replay/layer.js";
import { replayCycle } from "../engine/replay/replay.js";

const POOL = "PoolReplay11111111111111111111111111111111111";
const SOL_MINT = "So11111111111111111111111111111111111111112";

function recordingWithBinaryBody(body: string): NetworkRecording {
  return {
    key: [
      {
        argsKey: "key",
        args: "[]",
        outcome: {
          kind: "ok",
          value: {
            status: 200,
            statusText: "OK",
            headers: [["content-type", "application/octet-stream"]],
            body,
          },
        },
      },
    ],
  };
}

function binaryBody(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function makePoolState(binStep = 100) {
  return {
    address: POOL,
    tokenX: SOL_MINT,
    tokenY: "FakeToken1111111111111111111111111111111111",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tvlUsd: 200_000,
    volume24hUsd: 40_000,
    fees24hUsd: 400,
    apr: 60,
    activeBinId: 5_000,
    binStep,
    currentPrice: 150,
    timestamp: 1_700_000_000_000,
  };
}

function makeBinArray(activeBinId = 5_000, halfWidth = 20) {
  const bins = Array.from({ length: halfWidth * 2 }, (_, index) => ({
    binId: activeBinId - halfWidth + index,
    price: 150 + (index - halfWidth) * 0.1,
    reserveX: BigInt(1_000_000),
    reserveY: BigInt(1_000_000),
    liquiditySupply: BigInt(1_000_000_000),
  }));
  return {
    lowerBinId: activeBinId - halfWidth,
    upperBinId: activeBinId + halfWidth - 1,
    bins,
    activeBinId,
  };
}

/** A synthetic stand-in for the chain/HTTP boundary the live adapter implements. */
export function makeSyntheticBoundary(options: { binStep?: number } = {}): BoundaryServices {
  const pool = makePoolState(options.binStep ?? 100);
  return {
    adapter: {
      hasWallet: () => false,
      getWalletAddress: () => null,
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getNativeSolBalance: () => Effect.succeed(0n),
      getPoolState: () => Effect.succeed(pool),
      getBinArray: () => Effect.succeed(makeBinArray()),
      getPositions: () => Effect.succeed([]),
      getAllWalletPositions: () => Effect.succeed([]),
      discoverPools: () => Effect.succeed([]),
      getTokenPrices: () => Effect.succeed({}),
      getTokenBalance: () => Effect.succeed(0n),
      getTokenDecimals: () => Effect.succeed(9),
      getMintAuthorities: () =>
        Effect.succeed({ mintAuthority: null, freezeAuthority: null, transferFeeEnabled: false }),
      enterPosition: () =>
        Effect.succeed({
          positionPubKey: "synthetic-pos",
          txSignature: "synthetic-tx",
          depositMode: "two-sided" as const,
          amountXUsd: 50,
          amountYUsd: 50,
          entryOverheadUsd: 0,
        }),
      exitPosition: () => Effect.succeed({ txSignature: "synthetic-tx" }),
      rebalancePosition: () =>
        Effect.succeed({ positionPubKey: "synthetic-pos", txSignatures: ["synthetic-tx"] }),
      claimFees: () =>
        Effect.succeed({
          txSignature: "synthetic-tx",
          feeX: 0,
          feeY: 0,
          platformFeeX: 0,
          platformFeeY: 0,
          netFeeX: 0,
          netFeeY: 0,
        }),
      claimRewards: () =>
        Effect.succeed({
          skipped: true,
          skipReason: "no pending rewards",
          txSignatures: [],
          rewards: [],
        }),
      simulateRebalance: () =>
        Effect.succeed({
          estimatedFeesUsd: 0,
          estimatedCostUsd: 0,
          netBenefitUsd: 0,
          source: "pool-heuristic" as const,
        }),
      reportFeeCollection: () => Effect.void,
      swapUSDCForSOL: () => Effect.void,
      quoteSwapUSDCForToken: () => Effect.succeed({}),
      swapUSDCForToken: () => Effect.succeed("synthetic-tx"),
    },
    datapi: {
      getPoolData: () =>
        Effect.succeed({
          address: POOL,
          name: "REPLAY",
          tvlUsd: 200_000,
          volume24hUsd: 40_000,
          fees24hUsd: 400,
          apr: 20,
          apy: 20,
          currentPrice: 150,
          isBlacklisted: false,
          tokenXFreezeAuthorityDisabled: true,
          tokenYFreezeAuthorityDisabled: true,
          tokenXVerified: true,
          tokenYVerified: true,
        }),
    },
    gecko: { getPoolStats: () => Effect.succeed(null) },
    dexscreener: { getPoolStats: () => Effect.succeed(null) },
    raydium: { getPool: () => Effect.succeed(null), getTopPools: () => Effect.succeed([]) },
    orca: { getPool: () => Effect.succeed(null), getTopPools: () => Effect.succeed([]) },
    dlmmPro: { getPool: () => Effect.succeed(null), getTopPools: () => Effect.succeed([]) },
    revenueConfig: {
      getConfig: () => Effect.succeed({ tier: "free", platformFeeRate: 0 }),
      refreshConfig: () => Effect.succeed({ tier: "free", platformFeeRate: 0 }),
    },
    alert: { sendAlert: () => Effect.void, recordFeeClaim: () => Effect.void },
    copySignals: {
      getBoost: () => Effect.succeed({ boost: 0, wallets: [], ignored: 0 }),
    },
    blacklist: {
      isDeployerBlacklisted: () => false,
      isTokenBlacklisted: () => false,
      checkPool: () => Effect.void,
    },
  } as unknown as BoundaryServices;
}

/** Every method dies: proves a replay never reaches back into the source. */
function poisonBoundary(boundary: BoundaryServices): BoundaryServices {
  const boom = () => Effect.die(new Error("capture source consulted during replay"));
  const poisoned: Record<string, unknown> = {};
  for (const [service, api] of Object.entries(boundary as unknown as Record<string, object>)) {
    const wrapped: Record<string, unknown> = {};
    for (const method of Object.keys(api)) wrapped[method] = boom;
    poisoned[service] = wrapped;
  }
  return poisoned as unknown as BoundaryServices;
}

async function baseConfig(overrides: Partial<AppConfig> = {}): Promise<AppConfig> {
  const resolved = await Effect.runPromise(Effect.provide(ConfigService, ConfigLive));
  return {
    ...resolved,
    paperTrading: true,
    watchlistPools: [POOL],
    marketScanEnabled: false,
    enablePoolDiscovery: false,
    agentHttpPort: 0,
    scanIntervalMs: 3_600_000,
    autonomousTokenMode: "off",
    systemOneEnabled: false,
    // Pinned so the changed-gate test's 0.4 override is a real mutation of the
    // baseline digest rather than a restatement of the config default.
    minFeeIlRatio: 1.2,
    walletPrivateKey: "",
    heliusApiKey: "",
    solanaRpcUrl: "",
    ...overrides,
  };
}

describe("cycle record-and-replay", () => {
  // One capture feeds the shared-fixture tests: every replay is a full engine
  // boot, and on a loaded CI runner the boots — not the assertions — are what
  // spend the job's time budget.
  let work = "";
  let source: BoundaryServices;
  let captured: Awaited<ReturnType<typeof captureCycle>>;
  let fixture: CycleFixture;
  let baseline: Awaited<ReturnType<typeof replayCycle>>;
  let signalBaseline = 0;
  let realFetch: typeof fetch;

  beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    signalBaseline = process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
    // The suite is offline by contract, but the cycle also issues bare `fetch`
    // calls (GeckoTerminal OHLCV, token risk) that the capture seam passes
    // through. On a runner whose egress blackholes instead of refusing, those
    // hang the cycle for minutes; a refusing stub makes the whole file
    // deterministic and fast, and the recorded rejection is replayed as one.
    realFetch = globalThis.fetch;
    // SAFETY: the stub is installed for this file only and any consumer that
    // reaches for the richer `fetch` surface would fail loudly, not silently.
    globalThis.fetch = (async () => {
      throw new Error("offline replay suite: no outbound network");
    }) as unknown as typeof fetch;
    source = makeSyntheticBoundary();
    captured = await captureCycle({
      config: await baseConfig(),
      sourceDbPath: join(work, "no-source.db"),
      workDir: join(work, "capture"),
      // The same instance the poisoned-source test mutates below: poisoning a
      // boundary the capture never used would prove nothing.
      boundary: source,
      prismVersion: "test",
      frozenAtMs: 1_767_225_600_000,
      timeoutMs: 300_000,
    });
    fixture = parseFixture(serializeFixture(captured.fixture, "pretty"));
    baseline = await replayCycle({
      fixture,
      workDir: join(work, "replay-baseline"),
      timeoutMs: 300_000,
    });
  }, 600_000);

  afterAll(() => {
    globalThis.fetch = realFetch;
    rmSync(work, { recursive: true, force: true });
  });

  it("captures a cycle and replays it byte-identically, twice", async () => {
    expect(captured.fixture.expect.decisions.length).toBeGreaterThan(0);
    const second = await replayCycle({ fixture, workDir: join(work, "replay-second") });

    expect(baseline.difference).toBeNull();
    expect(baseline.matches).toBe(true);
    expect(second.difference).toBeNull();
    expect(baseline.digest).toBe(second.digest);
    expect(baseline.digest).toBe(traceDigest(fixture.expect));
    expect(baseline.misses).toEqual([]);
  }, 120_000);

  it("does not move for a formatting-only change to the fixture", async () => {
    const compact = parseFixture(serializeFixture(reverseObjectKeyOrder(fixture), "compact"));
    const fromCompact = await replayCycle({
      fixture: compact,
      workDir: join(work, "replay-compact"),
    });

    expect(fromCompact.digest).toBe(baseline.digest);
    expect(fromCompact.matches).toBe(true);
  }, 120_000);

  it("does move when a decision gate actually changes", async () => {
    const flipped: CycleFixture = {
      ...captured.fixture,
      config: {
        ...captured.fixture.config,
        // The captured cycle is stopped by the fee/IL floor (ratio 0.88 vs
        // 1.2); dropping the floor must let it through and change the trace.
        minFeeIlRatio: 0.4,
      },
    };

    const changed = await replayCycle({
      fixture: flipped,
      workDir: join(work, "replay-flipped"),
    });

    expect(baseline.matches).toBe(true);
    expect(changed.digest).not.toBe(baseline.digest);
    expect(changed.matches).toBe(false);
    expect(changed.difference).toMatch(/diverged on "reasoning"/);
    expect(changed.trace.decisions[0]?.reasoning).not.toContain("[fee-il-gate]");
  }, 120_000);

  it("answers from the fixture, never from the capture source", async () => {
    // Poison the real source before the replay: a regression that reaches back
    // into it now dies instead of quietly returning synthetic data again.
    const poisoned = poisonBoundary(source);
    for (const [service, api] of Object.entries(poisoned as unknown as Record<string, object>)) {
      const target = (source as unknown as Record<string, object>)[service];
      if (target === undefined) continue;
      for (const method of Object.keys(api)) {
        (target as Record<string, unknown>)[method] = () =>
          Effect.die(new Error("capture source consulted during replay"));
      }
    }
    const replay = await replayCycle({
      fixture,
      workDir: join(work, "replay-poisoned"),
    });
    expect(replay.matches).toBe(true);
    expect(replay.misses).toEqual([]);
  }, 120_000);

  it("redacts credentials before a fixture is written", async () => {
    const work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    try {
      // Deliberately not shaped like a real key: this suite must never trip a
      // secret scanner over the repo, and redaction is name-driven anyway.
      const secretKey = "not-a-real-private-key";
      const captured = await captureCycle({
        config: await baseConfig({
          walletPrivateKey: secretKey,
          heliusApiKey: "not-a-real-api-key",
          solanaRpcUrl: "https://rpc.invalid/",
          // Credentials whose name carries no "key"/"secret" hint — the redaction
          // rule must catch a `…Token` tail too, not just credential-shaped values.
          githubToken: "not-a-real-github-token",
          cloudflareApiToken: "not-a-real-cloudflare-token",
          copySignalsToken: "not-a-real-copy-feed-token",
        }),
        sourceDbPath: join(work, "no-source.db"),
        workDir: join(work, "capture"),
        boundary: makeSyntheticBoundary(),
        prismVersion: "test",
        frozenAtMs: 1_767_225_600_000,
      });
      const text = serializeFixture(captured.fixture, "pretty");

      expect(text).not.toContain(secretKey);
      expect(text).not.toContain("not-a-real-api-key");
      expect(captured.fixture.config.walletPrivateKey).toBe(REDACTION_PLACEHOLDER);
      expect(captured.fixture.redactions).toContain("walletPrivateKey");
      expect(captured.fixture.redactions).toContain("heliusApiKey");
      expect(captured.fixture.redactions).toContain("solanaRpcUrl");
      expect(captured.fixture.redactions).toContain("githubToken");
      expect(captured.fixture.redactions).toContain("cloudflareApiToken");
      expect(captured.fixture.redactions).toContain("copySignalsToken");
      expect(text).not.toContain("not-a-real-github-token");
      expect(text).not.toContain("not-a-real-cloudflare-token");
      expect(findCredentialText(captured.fixture)).toEqual([]);

      // The redacted fixture must still replay.
      const replay = await replayCycle({ fixture: captured.fixture, workDir: join(work, "r") });
      expect(replay.matches).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);

  it("captures from an existing profile database and keeps every open position", async () => {
    const work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    try {
      const sourceDb = join(work, "profile.db");
      seedProfileDatabase(sourceDb);
      const captured = await captureCycle({
        config: await baseConfig(),
        sourceDbPath: sourceDb,
        workDir: join(work, "capture"),
        boundary: makeSyntheticBoundary(),
        prismVersion: "test",
        frozenAtMs: 1_767_225_600_000,
      });

      const seeded = captured.fixture.seed.tables.positions ?? [];
      const ids = seeded.map((row) => row.position_id);
      // Both open rows on the same pool survive: the seed dedupes by row
      // identity, not by pool address, and never drops live exposure.
      expect(ids).toContain("open-a");
      expect(ids).toContain("open-b");
      // Source insertion order, so the restored table hands out the same rowids
      // and startup hydrates positions in the order the captured run did.
      expect(ids).toEqual(["open-a", "open-b", "closed-0", "closed-1", "closed-2"]);
      expect(captured.fixture.seed.tables.metadata ?? []).not.toHaveLength(0);

      const replay = await replayCycle({
        fixture: captured.fixture,
        workDir: join(work, "replay"),
      });
      expect(replay.difference).toBeNull();
      expect(replay.matches).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);

  it("removes every scratch SQLite sidecar including -journal", () => {
    const work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    try {
      const dbPath = join(work, "capture.db");
      const files = ["", "-wal", "-shm", "-journal"].map((suffix) => `${dbPath}${suffix}`);
      for (const file of files) writeFileSync(file, "stale", "utf8");
      removeDatabaseFiles(dbPath);
      for (const file of files) expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("refuses a scratch directory that would overwrite the source database", async () => {
    const work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    try {
      // The scratch database is `<workDir>/capture.db`; a profile of that name
      // inside the work dir IS the scratch target, and deleting it would destroy
      // the profile the capture is supposed to only read.
      const sourceDb = join(work, "capture.db");
      seedProfileDatabase(sourceDb);
      await expect(
        captureCycle({
          config: await baseConfig(),
          sourceDbPath: sourceDb,
          workDir: work,
          boundary: makeSyntheticBoundary(),
          prismVersion: "test",
        }),
      ).rejects.toThrow(/aliases the source database/);
      expect(assertNoSourceCollision).toBeTypeOf("function");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses a fixture path that aliases the source database", () => {
    const dbPath = join(tmpdir(), "prism-replay-collision", "profile.db");
    expect(() => assertNoSourceCollision(dbPath, dbPath, "fixture output")).toThrow(
      /aliases the source database/,
    );
    expect(() => assertNoSourceCollision(dbPath, `${dbPath}-wal`, "fixture output")).toThrow(
      /aliases the source database/,
    );
    expect(() =>
      assertNoSourceCollision(
        dbPath,
        join(tmpdir(), "elsewhere", "fixture.json"),
        "fixture output",
      ),
    ).not.toThrow();
  });

  it("leaves no signal handlers behind after a cycle", () => {
    // The shared capture and its baseline replay ran before this test.
    const after = process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
    expect(after).toBe(signalBaseline);
  });

  it("refuses to capture a paper profile that routes EXITs live", async () => {
    const work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    try {
      await expect(
        captureCycle({
          config: await baseConfig({ paperModeExitLive: true }),
          sourceDbPath: join(work, "no-source.db"),
          workDir: join(work, "capture"),
          boundary: makeSyntheticBoundary(),
          prismVersion: "test",
        }),
      ).rejects.toThrow(/PAPER_MODE_EXIT_LIVE|live exit routing/i);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses to capture a live-trading cycle", async () => {
    const work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    try {
      await expect(
        captureCycle({
          config: await baseConfig({ paperTrading: false }),
          sourceDbPath: join(work, "no-source.db"),
          workDir: join(work, "capture"),
          boundary: makeSyntheticBoundary(),
          prismVersion: "test",
        }),
      ).rejects.toThrow(/paper/i);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);
});

/**
 * A profile-shaped database: one pool with two open positions (the seed must
 * keep both) plus closed history on the same pool (which the row cap is free to
 * trim).
 */
function seedProfileDatabase(path: string): void {
  const db = createDatabase(path);
  try {
    const insert = db.query(
      `INSERT INTO positions
         (pool_address, position_id, venue, deposited_usd, current_value_usd,
          lower_bin_id, upper_bin_id, active_bin_id, timestamp, closed_at, paper_exited_at)
       VALUES (?, ?, 'meteora-dlmm', ?, ?, 4990, 5010, 5000, ?, ?, ?)`,
    );
    for (const id of ["open-a", "open-b"]) {
      insert.run(POOL, id, 100, 101, 1_700_000_000_000, null, null);
    }
    for (let i = 0; i < 3; i++) {
      insert.run(POOL, `closed-${i}`, 100, 99, 1_690_000_000_000, 1_690_000_000_000 + i, null);
    }
    db.query("INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)").run(
      "probe",
      "1",
      1_700_000_000_000,
    );
  } finally {
    db.close();
  }
}

describe("replay seams", () => {
  it("round-trips a domain error so handlers still see its class", async () => {
    const failing = {
      checkPool: () =>
        Effect.fail(new BlacklistError({ message: "token is blacklisted", poolAddress: POOL })),
    };
    const sink: BoundarySink = { recording: {} };
    const wrapped = recordingBoundary("blacklist", failing, sink);

    const exit = await Effect.runPromiseExit(
      // SAFETY: recordingBoundary forwards the wrapped method's effect unchanged.
      wrapped.checkPool() as Effect.Effect<unknown, BlacklistError>,
    );
    expect(exit._tag).toBe("Failure");

    const misses: Array<{ service: string; method: string; argsKey: string; args: string }> = [];
    const replay = replayingBoundary("blacklist", sink.recording, misses) as typeof failing;
    const replayed = await Effect.runPromiseExit(
      // SAFETY: the replayed method carries the recorded error channel.
      replay.checkPool() as Effect.Effect<unknown, BlacklistError>,
    );
    expect(replayed._tag).toBe("Failure");
    if (replayed._tag !== "Failure") throw new Error("unreachable");
    const failure = replayed.cause.reasons.find((reason) => reason._tag === "Fail");
    // SAFETY: a Fail reason carries the error the effect failed with.
    const error = (failure as { error?: unknown } | undefined)?.error;
    expect(error).toBeInstanceOf(BlacklistError);
    expect(misses).toEqual([]);
  });

  it("keeps a wrapped error's cause so recovery branches replay", async () => {
    const inner = new PositionEnterError({
      message: "entry outcome unknown",
      poolAddress: POOL,
      positionPubKey: POOL,
      outcome: "unknown",
      stage: "confirm",
      submittedTxSignature: null,
    });
    const outer = new AdapterError({ message: "adapter wrapped the entry", cause: inner });
    const failing = { enterPosition: () => Effect.fail(outer) };
    const sink: BoundarySink = { recording: {} };
    const wrapped = recordingBoundary("adapter", failing, sink);
    await Effect.runPromiseExit(
      // SAFETY: recordingBoundary forwards the wrapped effect unchanged.
      wrapped.enterPosition() as Effect.Effect<unknown, AdapterError>,
    );

    const misses: Array<{ service: string; method: string; argsKey: string; args: string }> = [];
    const replay = replayingBoundary(
      "adapter",
      sink.recording,
      misses,
    ) as unknown as typeof failing;
    const replayed = await Effect.runPromiseExit(
      // SAFETY: the replayed method carries the recorded error channel.
      replay.enterPosition() as Effect.Effect<unknown, AdapterError>,
    );
    if (replayed._tag !== "Failure") throw new Error("replay did not fail");
    const failure = replayed.cause.reasons.find((reason) => reason._tag === "Fail");
    // SAFETY: a Fail reason carries the error the effect failed with.
    const error = (failure as { error?: unknown } | undefined)?.error;
    expect(error).toBeInstanceOf(AdapterError);
    // The engine marks an ENTER unresolved by walking the wrapped cause; the
    // replayed AdapterError has to carry the same nested PositionEnterError.
    const unwrapped = positionEnterErrorFrom(error);
    expect(unwrapped).toBeInstanceOf(PositionEnterError);
    expect(unwrapped?.outcome).toBe("unknown");
    expect(misses).toEqual([]);
  });

  it("captures a self-referential cause without recursing", () => {
    const looped = new AdapterError({ message: "loop" });
    Object.defineProperty(looped, "cause", { value: looped, enumerable: true, configurable: true });
    // The cycle is dropped rather than followed, and nothing throws.
    const fields = captureErrorFields(looped);
    expect(fields?.cause).toBeUndefined();
  });

  it("records a rejected fetch and replays the rejection without a miss", async () => {
    const realFetch = globalThis.fetch;
    const recording: NetworkRecording = {};
    try {
      // SAFETY: the seam is the only consumer of the global fetch here.
      globalThis.fetch = (async () => {
        throw new Error("upstream timed out");
      }) as unknown as typeof fetch;
      const record = installNetworkSeam({ mode: "record", recording });
      try {
        await expect(globalThis.fetch("https://api.invalid/token-risk")).rejects.toThrow(
          /upstream timed out/,
        );
      } finally {
        record.restore();
      }
      expect(Object.keys(recording)).toHaveLength(1);

      const misses: Array<{ key: string; method: string; url: string }> = [];
      const replay = installNetworkSeam({ mode: "replay", recording, misses });
      try {
        await expect(globalThis.fetch("https://api.invalid/token-risk")).rejects.toThrow(
          /upstream timed out/,
        );
      } finally {
        replay.restore();
      }
      expect(misses).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("records a cloned-body read failure and replays it without a miss", async () => {
    const realFetch = globalThis.fetch;
    const recording: NetworkRecording = {};
    try {
      const broken = {
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        clone: () => ({
          text: async () => {
            throw new Error("body stream interrupted");
          },
        }),
      };
      // SAFETY: the seam only reads status, statusText, headers, and clone().text().
      globalThis.fetch = (async () => broken) as unknown as typeof fetch;
      const record = installNetworkSeam({ mode: "record", recording });
      try {
        await expect(globalThis.fetch("https://api.invalid/body")).rejects.toThrow(
          /body stream interrupted/,
        );
      } finally {
        record.restore();
      }
      const calls = Object.values(recording)[0] ?? [];
      expect(calls).toHaveLength(1);
      expect(calls[0]?.outcome.kind).toBe("fail");

      const misses: Array<{ key: string; method: string; url: string }> = [];
      const replay = installNetworkSeam({ mode: "replay", recording, misses });
      try {
        await expect(globalThis.fetch("https://api.invalid/body")).rejects.toThrow(
          /body stream interrupted/,
        );
      } finally {
        replay.restore();
      }
      expect(misses).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("does not report an interrupted cycle as completed, while an empty scan completes", async () => {
    const work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    try {
      let reachedPoolRead = false;
      const hanging = makeSyntheticBoundary();
      const boundary: BoundaryServices = {
        ...hanging,
        adapter: {
          ...hanging.adapter,
          getPoolState: () => {
            reachedPoolRead = true;
            return Effect.never;
          },
        },
      };
      const interrupted = await runOneCycle({
        config: await baseConfig(),
        dbPath: join(work, "interrupted.db"),
        boundary,
        frozenAtMs: 1_767_225_600_000,
        timeoutMs: 2_000,
      });
      expect(reachedPoolRead).toBe(true);
      expect(interrupted.completed).toBe(false);

      await expect(
        captureCycle({
          config: await baseConfig(),
          sourceDbPath: join(work, "no-source.db"),
          workDir: join(work, "capture-interrupted"),
          boundary,
          prismVersion: "test",
          frozenAtMs: 1_767_225_600_000,
          timeoutMs: 2_000,
        }),
      ).rejects.toThrow(/capture incomplete/);

      const empty = await runOneCycle({
        config: await baseConfig({ watchlistPools: [] }),
        dbPath: join(work, "empty.db"),
        boundary: makeSyntheticBoundary(),
        frozenAtMs: 1_767_225_600_000,
        timeoutMs: 30_000,
      });
      expect(empty.completed).toBe(true);
      expect(empty.trace.summary).toEqual({ scanned: 0, decided: 0, executed: 0, failed: 0 });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);

  it("round-trips a binary response body byte for byte", async () => {
    const realFetch = globalThis.fetch;
    const recording: NetworkRecording = {};
    const payload = new Uint8Array([0, 1, 2, 255, 128, 64]);
    try {
      // SAFETY: the seam is the only consumer of the global fetch here.
      globalThis.fetch = (async () =>
        new Response(payload, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        })) as unknown as typeof fetch;
      const record = installNetworkSeam({ mode: "record", recording });
      try {
        const response = await globalThis.fetch("https://api.invalid/binary");
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(payload);
      } finally {
        record.restore();
      }

      const misses: Array<{ key: string; method: string; url: string }> = [];
      const replay = installNetworkSeam({ mode: "replay", recording, misses });
      try {
        const response = await globalThis.fetch("https://api.invalid/binary");
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(payload);
      } finally {
        replay.restore();
      }
      expect(misses).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("treats media types case-insensitively when capturing binary bodies", async () => {
    const realFetch = globalThis.fetch;
    const recording: NetworkRecording = {};
    const payload = new Uint8Array([0, 255, 128, 1]);
    try {
      // SAFETY: the seam is the only consumer of the global fetch here.
      globalThis.fetch = (async () =>
        new Response(payload, {
          status: 200,
          headers: { "content-type": "Application/Octet-Stream" },
        })) as unknown as typeof fetch;
      const record = installNetworkSeam({ mode: "record", recording });
      try {
        await globalThis.fetch("https://api.invalid/mixed-case");
      } finally {
        record.restore();
      }
      const misses: Array<{ key: string; method: string; url: string }> = [];
      const replay = installNetworkSeam({ mode: "replay", recording, misses });
      try {
        const response = await globalThis.fetch("https://api.invalid/mixed-case");
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(payload);
      } finally {
        replay.restore();
      }
      expect(misses).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("scans decoded binary bodies for credentials without flagging base64 runs", () => {
    const fixtureWith = (body: string): CycleFixture =>
      // SAFETY: findCredentialText only reads fixture.network for the binary-body scan.
      ({ network: recordingWithBinaryBody(body) }) as unknown as CycleFixture;
    expect(
      findCredentialText(fixtureWith(binaryBody("Bearer supersecrettoken1234567890"))),
    ).toContain("bearer-token");
    expect(findCredentialText(fixtureWith(Buffer.alloc(64).toString("base64")))).toEqual([]);
  });

  it("replays a recorded null-body status without constructing an illegal body", async () => {
    const realFetch = globalThis.fetch;
    const recording: NetworkRecording = {};
    try {
      // SAFETY: the seam is the only consumer of the global fetch here.
      globalThis.fetch = (async () =>
        new Response(null, { status: 204 })) as unknown as typeof fetch;
      const record = installNetworkSeam({ mode: "record", recording });
      try {
        const response = await globalThis.fetch("https://api.invalid/empty");
        expect(response.status).toBe(204);
      } finally {
        record.restore();
      }

      const misses: Array<{ key: string; method: string; url: string }> = [];
      const replay = installNetworkSeam({ mode: "replay", recording, misses });
      try {
        const response = await globalThis.fetch("https://api.invalid/empty");
        expect(response.status).toBe(204);
        expect(await response.text()).toBe("");
      } finally {
        replay.restore();
      }
      expect(misses).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("matches a token request across redacted credentials", async () => {
    const realFetch = globalThis.fetch;
    const recording: NetworkRecording = {};
    const respond = async () => new Response("{}", { status: 200 });
    try {
      // SAFETY: the seam is the only consumer of the global fetch here.
      globalThis.fetch = respond as unknown as typeof fetch;
      const record = installNetworkSeam({ mode: "record", recording });
      try {
        await globalThis.fetch("https://api.gopluslabs.invalid/api/v1/token", {
          method: "POST",
          body: JSON.stringify({
            app_key: "capture-key",
            sign: "capture-sign",
            time: 1_700_000_000,
          }),
        });
      } finally {
        record.restore();
      }
      const text = JSON.stringify(recording);
      expect(text).not.toContain("capture-key");
      expect(text).not.toContain("capture-sign");

      const misses: Array<{ key: string; method: string; url: string }> = [];
      const replay = installNetworkSeam({ mode: "replay", recording, misses });
      try {
        // Different credentials, same request: the replay must answer it.
        const response = await globalThis.fetch("https://api.gopluslabs.invalid/api/v1/token", {
          method: "POST",
          body: JSON.stringify({ app_key: "replay-key", sign: "replay-sign", time: 1_700_000_000 }),
        });
        expect(response.status).toBe(200);
      } finally {
        replay.restore();
      }
      expect(misses).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("keeps keyed state and the whole position ledger in the seed", () => {
    const work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    try {
      const sourceDb = join(work, "profile.db");
      const db = createDatabase(sourceDb);
      try {
        const insertPosition = db.query(
          `INSERT INTO positions
             (pool_address, position_id, venue, deposited_usd, current_value_usd,
              lower_bin_id, upper_bin_id, active_bin_id, timestamp, closed_at, paper_exited_at)
           VALUES (?, ?, 'meteora-dlmm', ?, ?, 4990, 5010, 5000, ?, ?, ?)`,
        );
        // More closed rows than the old cap: the oldest realized loss still
        // counts toward the paper-cash reconstruction.
        for (let i = 0; i < 620; i++) {
          insertPosition.run(
            POOL,
            `closed-${i}`,
            100,
            99,
            1_690_000_000_000,
            1_690_000_000_000 + i,
            null,
          );
        }
        const insertMeta = db.query(
          "INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
        );
        for (let i = 0; i < 1_100; i++) insertMeta.run(`filler-${i}`, "1", 1);
        insertMeta.run("evolved_thresholds:normal", '{"minFeeIlRatio":1.4}', 2);
        insertMeta.run("copy_signal_v2_last_seq:feed=100", "77", 3);
      } finally {
        db.close();
      }

      const seed = dumpSeed(sourceDb);
      const positions = seed.tables.positions ?? [];
      expect(positions).toHaveLength(620);
      const metadataKeys = (seed.tables.metadata ?? []).map((row) => row.key);
      expect(metadataKeys).toContain("evolved_thresholds:normal");
      expect(metadataKeys).toContain("copy_signal_v2_last_seq:feed=100");

      // The scratch cache the capture layer reads starts from those watermarks.
      const scratch = join(work, "boundary-cache.db");
      expect(seedMetadataCache(sourceDb, scratch)).toBeGreaterThanOrEqual(1_102);
      const check = createDatabase(scratch);
      try {
        const row = check
          .query("SELECT value FROM metadata WHERE key = ?")
          .get("copy_signal_v2_last_seq:feed=100");
        expect(row).toEqual({ value: "77" });
      } finally {
        check.close();
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("resets a stale boundary cache before reseeding source metadata", () => {
    const work = mkdtempSync(join(tmpdir(), "prism-replay-"));
    try {
      const sourceDb = join(work, "profile.db");
      const source = createDatabase(sourceDb);
      try {
        source
          .query("INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)")
          .run("copy_signal_v2_last_seq:feed=100", "7", 1);
      } finally {
        source.close();
      }
      const scratch = join(work, "boundary-cache.db");
      const previous = createDatabase(scratch);
      try {
        const insert = previous.query(
          "INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
        );
        insert.run("copy_signal_v2_last_seq:feed=100", "99", 2);
        insert.run("copy_signal_v2_last_seq:feed=stale", "42", 2);
      } finally {
        previous.close();
      }
      writeFileSync(`${scratch}-wal`, "stale-wal");
      writeFileSync(`${scratch}-shm`, "stale-shm");
      writeFileSync(`${scratch}-journal`, "stale-journal");

      resetMetadataCache(scratch);
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(`${scratch}-wal`)).toBe(false);
      expect(existsSync(`${scratch}-shm`)).toBe(false);
      expect(existsSync(`${scratch}-journal`)).toBe(false);

      expect(seedMetadataCache(sourceDb, scratch)).toBe(1);
      const check = createDatabase(scratch);
      try {
        expect(
          check
            .query("SELECT value FROM metadata WHERE key = ?")
            .get("copy_signal_v2_last_seq:feed=100"),
        ).toEqual({ value: "7" });
        expect(
          check
            .query("SELECT value FROM metadata WHERE key = ?")
            .get("copy_signal_v2_last_seq:feed=stale"),
        ).toBeNull();
      } finally {
        check.close();
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("numbers generated ids independently of object key order", () => {
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    const summary = { scanned: 0, decided: 0, executed: 0, failed: 0 };
    const one = traceText({
      summary,
      decisions: [
        // SAFETY: the trace decision fields are exercised as opaque values here.
        { reasoning: first, error: second } as never,
      ],
    });
    const other = traceText({
      summary,
      decisions: [
        // SAFETY: same values, inserted in the opposite key order.
        { error: second, reasoning: first } as never,
      ],
    });
    expect(other).toBe(one);
  });
});

/** Rebuild a value with every object's keys in reverse order (formatting noise). */
function reverseObjectKeyOrder<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => reverseObjectKeyOrder(entry)) as T;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).reverse()) {
    out[key] = reverseObjectKeyOrder((value as Record<string, unknown>)[key]);
  }
  return out as T;
}
