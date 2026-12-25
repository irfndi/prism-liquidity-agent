import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "../engine/db.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import {
  JUPITER_V2_SHADOW_EVIDENCE_MAX_COUNT_KEYS,
  JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES,
  JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD,
  appendJupiterV2ShadowEvidence,
  buildJupiterV2ShadowEvidenceEntry,
  createJupiterV2ShadowEvidenceRecorder,
  emptyJupiterV2ShadowEvidenceStore,
  parseJupiterV2ShadowEvidence,
  recordJupiterV2ShadowEvidence,
  serializeJupiterV2ShadowEvidence,
  type JupiterV2ShadowEvidenceEntry,
  type JupiterV2ShadowEvidenceStore,
} from "../engine/jupiter-v2-evidence.js";
import {
  JUPITER_V2_PROMOTION_THRESHOLDS,
  evaluateJupiterV2PromotionGate,
} from "../engine/jupiter-v2-promotion.js";
import {
  buildJupiterV2ShadowReport,
  formatJupiterV2ShadowReportText,
  readJupiterV2ShadowEvidenceRaw,
} from "../engine/jupiter-v2-report.js";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "cli", "index.ts");

function entry(
  overrides: Partial<JupiterV2ShadowEvidenceEntry> = {},
): JupiterV2ShadowEvidenceEntry {
  return {
    at: NOW - 20 * DAY_MS,
    router: "metis",
    decision: "v2",
    v2NetOutAtomic: "1020000",
    v1NetOutAtomic: "1000000",
    deltaBps: 200,
    priorityFeeLamports: 5_000,
    invariantOk: true,
    verified: true,
    violationCodes: [],
    fallbackReason: null,
    latencyMs: 40,
    ...overrides,
  };
}

function appendAll(
  entries: ReadonlyArray<JupiterV2ShadowEvidenceEntry>,
  store: JupiterV2ShadowEvidenceStore = emptyJupiterV2ShadowEvidenceStore(),
): JupiterV2ShadowEvidenceStore {
  return entries.reduce((acc, current) => appendJupiterV2ShadowEvidence(acc, current), store);
}

function readyStore(
  options: {
    readonly count?: number;
    readonly spanDays?: number;
    readonly overridesFor?: (index: number) => Partial<JupiterV2ShadowEvidenceEntry>;
  } = {},
): JupiterV2ShadowEvidenceStore {
  const count = options.count ?? 100;
  const spanDays = options.spanDays ?? 15;
  const spanMs = spanDays * DAY_MS;
  const entries = Array.from({ length: count }, (_, index) => {
    const at =
      count <= 1 ? NOW - spanMs : NOW - spanMs + Math.floor((spanMs * index) / (count - 1));
    return entry({
      at,
      deltaBps: 200 + (index % 5),
      ...options.overridesFor?.(index),
    });
  });
  return appendAll(entries);
}

function decodeBytes(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function runCli(args: readonly string[]) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env: { ...process.env, NO_COLOR: "1" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: decodeBytes(result.stdout),
    stderr: decodeBytes(result.stderr),
  };
}

describe("Jupiter Swap V2 shadow evidence ledger", () => {
  it("bounds the ring to the newest entries while keeping lifetime counters", () => {
    const total = JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES + 50;
    const entries = Array.from({ length: total }, (_, index) =>
      entry({
        at: NOW - (total - index) * 60_000,
        router: index % 2 === 0 ? "metis" : "dflow",
        decision: index % 10 === 0 ? "fallback-v1" : "v2",
        fallbackReason: index % 10 === 0 ? "v2_rate_limited" : null,
        deltaBps: index % 10 === 0 ? null : 100,
        verified: index % 10 !== 0,
        invariantOk: index % 10 !== 0,
      }),
    );
    const store = appendAll(entries);
    expect(store.entries).toHaveLength(JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES);
    expect(store.entries[0]?.at).toBe(entries[50]?.at);
    expect(store.entries[store.entries.length - 1]?.at).toBe(entries[total - 1]?.at);
    expect(store.counters.totalRecorded).toBe(total);
    expect(store.counters.v2 + store.counters.fallbackV1).toBe(total);
    expect(store.counters.verified).toBe(total - Math.ceil(total / 10));
    expect(store.fallbackReasons["v2_rate_limited"]).toBe(Math.ceil(total / 10));

    const parsed = parseJupiterV2ShadowEvidence(serializeJupiterV2ShadowEvidence(store));
    expect(parsed.status).toBe("valid");
    expect(parsed.droppedEntries).toBe(0);
    expect(parsed.store.entries).toHaveLength(JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES);
    expect(parsed.store.counters).toEqual(store.counters);
  });

  it("caps fallback-reason and router count keys and drops malformed entries fail-closed", () => {
    let store = emptyJupiterV2ShadowEvidenceStore();
    for (let index = 0; index < 60; index += 1) {
      store = appendJupiterV2ShadowEvidence(
        store,
        entry({ fallbackReason: `reason-${index}`, decision: "fallback-v1" }),
      );
    }
    expect(Object.keys(store.fallbackReasons).length).toBeLessThanOrEqual(
      JUPITER_V2_SHADOW_EVIDENCE_MAX_COUNT_KEYS,
    );

    const raw = JSON.stringify({
      ...store,
      entries: [
        ...store.entries,
        { at: "bad", decision: "v2" },
        { ...entry(), at: NOW + 1, v2NetOutAtomic: "not-digits" },
      ],
    });
    const parsed = parseJupiterV2ShadowEvidence(raw);
    expect(parsed.status).toBe("valid");
    expect(parsed.droppedEntries).toBe(2);
    expect(parsed.store.entries.every((candidate) => candidate.at > 0)).toBe(true);

    expect(parseJupiterV2ShadowEvidence(null).status).toBe("missing");
    expect(parseJupiterV2ShadowEvidence("{not-json").status).toBe("invalid");
    expect(parseJupiterV2ShadowEvidence(JSON.stringify({ version: 99, entries: [] })).status).toBe(
      "invalid",
    );
  });

  it("trims an oversized persisted ring on parse and reports dropped excess", () => {
    const store = readyStore({ count: 10 });
    const raw = JSON.stringify({
      ...store,
      entries: Array.from({ length: JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES + 7 }, (_, index) =>
        entry({ at: NOW - (JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES + 7 - index) * 1000 }),
      ),
    });
    const parsed = parseJupiterV2ShadowEvidence(raw);
    expect(parsed.status).toBe("valid");
    expect(parsed.store.entries).toHaveLength(JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES);
    expect(parsed.droppedEntries).toBe(7);
  });

  it("builds a compact secrets-free entry from a comparison outcome", () => {
    const built = buildJupiterV2ShadowEvidenceEntry({
      atMs: NOW,
      router: "jupiterz",
      decision: "v2",
      v2NetOutAtomic: 6_666_661_667n,
      v1NetOutAtomic: 6_600_000_000n,
      deltaBps: 101.01,
      priorityFeeLamports: 5_000,
      invariantOk: true,
      verified: true,
      violationCodes: [
        "unresolved_lookup_account",
        "unresolved_lookup_account",
        "disallowed_program",
      ],
      fallbackReason: null,
      latencyMs: 37,
    });
    expect(built).toEqual({
      at: NOW,
      router: "jupiterz",
      decision: "v2",
      v2NetOutAtomic: "6666661667",
      v1NetOutAtomic: "6600000000",
      deltaBps: 101.01,
      priorityFeeLamports: 5_000,
      invariantOk: true,
      verified: true,
      violationCodes: ["unresolved_lookup_account", "disallowed_program"],
      fallbackReason: null,
      latencyMs: 37,
    });
    const infiniteDelta = buildJupiterV2ShadowEvidenceEntry({
      atMs: NOW,
      router: null,
      decision: "fallback-v1",
      v2NetOutAtomic: 0n,
      v1NetOutAtomic: 0n,
      deltaBps: Number.POSITIVE_INFINITY,
      priorityFeeLamports: 0,
      invariantOk: false,
      verified: false,
      violationCodes: [],
      fallbackReason: "v2_transport_error",
      latencyMs: 0,
    });
    expect(infiniteDelta?.deltaBps).toBeNull();
    const serialized = serializeJupiterV2ShadowEvidence(appendAll([built!]));
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("api.jup.ag");
    expect(serialized).not.toContain("wallet");
  });

  it("persists entries through the metadata seam and the recorder fails open", async () => {
    const layer = DbLive(":memory:");
    const stored = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* recordJupiterV2ShadowEvidence(db, entry({ at: NOW - 2 * DAY_MS }));
        yield* recordJupiterV2ShadowEvidence(db, entry({ at: NOW - DAY_MS }));
        const recorder = createJupiterV2ShadowEvidenceRecorder(db);
        yield* Effect.promise(() => Promise.resolve(recorder(entry({ at: NOW }))));
        const raw = yield* db.getMetadata(JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD);
        return raw;
      }).pipe(Effect.provide(layer)),
    );
    const parsed = parseJupiterV2ShadowEvidence(stored);
    expect(parsed.status).toBe("valid");
    expect(parsed.store.entries).toHaveLength(3);
    expect(parsed.store.counters.totalRecorded).toBe(3);
    expect(parsed.store.updatedAtMs).toBe(NOW);

    const failingDb = {
      getMetadata: () => Effect.fail(new Error("metadata read failed")),
      setMetadata: () => Effect.fail(new Error("metadata write failed")),
    };
    await expect(
      Promise.resolve(createJupiterV2ShadowEvidenceRecorder(failingDb)(entry())),
    ).resolves.toBeUndefined();
    await expect(
      Effect.runPromise(recordJupiterV2ShadowEvidence(failingDb, entry())),
    ).resolves.toBeUndefined();

    const throwingDb = {
      getMetadata: (): Effect.Effect<string | null, Error> => {
        throw new Error("sync throw");
      },
      setMetadata: () => Effect.void,
    };
    await expect(
      Promise.resolve(createJupiterV2ShadowEvidenceRecorder(throwingDb)(entry())),
    ).resolves.toBeUndefined();
  });
});

describe("Jupiter Swap V2 promotion gate", () => {
  it("returns READY when every pre-registered criterion passes", () => {
    const gate = evaluateJupiterV2PromotionGate(readyStore(), { nowMs: NOW });
    expect(gate.verdict).toBe("READY");
    expect(gate.reasons).toEqual([]);
    expect(gate.liveExecutionEnabled).toBe(false);
    expect(gate.thresholds).toEqual(JUPITER_V2_PROMOTION_THRESHOLDS);
    expect(gate.criteria.sampleSize.pass).toBe(true);
    expect(gate.criteria.sampleSize.quoteCount).toBe(100);
    expect(gate.criteria.windowSpan.pass).toBe(true);
    expect(gate.criteria.windowSpan.windowDays).toBeCloseTo(15, 6);
    expect(gate.criteria.invariantPassRate.pass).toBe(true);
    expect(gate.criteria.fallbackRate.pass).toBe(true);
    expect(gate.criteria.netImprovement.pass).toBe(true);
    expect(gate.stats.winRate).toBe(1);
    expect(gate.stats.fallbackRate).toBe(0);
    expect(gate.stats.lifetimeRecorded).toBe(100);
  });

  it("computes delta/win-rate/median/min/max statistics deterministically", () => {
    const store = appendAll([
      entry({ at: NOW - 4 * DAY_MS, deltaBps: -100 }),
      entry({ at: NOW - 3 * DAY_MS, deltaBps: 0 }),
      entry({ at: NOW - 2 * DAY_MS, deltaBps: 100, router: "dflow" }),
      entry({ at: NOW - DAY_MS, deltaBps: 400, router: "dflow" }),
    ]);
    const gate = evaluateJupiterV2PromotionGate(store, { nowMs: NOW });
    expect(gate.stats.deltaSampleCount).toBe(4);
    expect(gate.stats.meanDeltaBps).toBe(100);
    expect(gate.stats.medianDeltaBps).toBe(50);
    expect(gate.stats.minDeltaBps).toBe(-100);
    expect(gate.stats.maxDeltaBps).toBe(400);
    expect(gate.stats.winRate).toBe(0.5);
    expect(gate.stats.improvedCount).toBe(2);
    expect(gate.stats.worseCount).toBe(1);
    expect(gate.stats.tieCount).toBe(1);
    expect(gate.stats.routerCounts).toEqual([
      { router: "dflow", count: 2 },
      { router: "metis", count: 2 },
    ]);
    expect(gate.stats.windowDays).toBeCloseTo(3, 6);
  });

  it("fails closed NOT_READY on missing, empty, malformed, or partial evidence", () => {
    for (const raw of [null, "", "{not-json", JSON.stringify({ version: 1 })]) {
      const parsed = parseJupiterV2ShadowEvidence(raw);
      const gate = evaluateJupiterV2PromotionGate(parsed.store, { nowMs: NOW });
      expect(gate.verdict, String(raw)).toBe("NOT_READY");
      expect(gate.criteria.sampleSize.known).toBe(false);
      expect(gate.criteria.sampleSize.pass).toBe(false);
      expect(gate.criteria.windowSpan.known).toBe(false);
      expect(gate.criteria.invariantPassRate.known).toBe(false);
      expect(gate.criteria.fallbackRate.known).toBe(false);
      expect(gate.criteria.netImprovement.known).toBe(false);
      expect(gate.stats.meanDeltaBps).toBeNull();
      expect(gate.reasons.length).toBe(5);
      expect(gate.reasons[0]).toContain("no shadow evidence recorded");
    }
  });

  it("requires at least 100 verified quotes and a 14-day observation window", () => {
    const tooFew = evaluateJupiterV2PromotionGate(readyStore({ count: 99 }), { nowMs: NOW });
    expect(tooFew.verdict).toBe("NOT_READY");
    expect(tooFew.criteria.sampleSize.pass).toBe(false);
    expect(tooFew.criteria.sampleSize.quoteCount).toBe(99);
    expect(tooFew.reasons.some((reason) => reason.includes("sampleSize"))).toBe(true);

    const shortWindow = evaluateJupiterV2PromotionGate(readyStore({ spanDays: 13 }), {
      nowMs: NOW,
    });
    expect(shortWindow.verdict).toBe("NOT_READY");
    expect(shortWindow.criteria.sampleSize.pass).toBe(true);
    expect(shortWindow.criteria.windowSpan.pass).toBe(false);
    expect(shortWindow.criteria.windowSpan.windowDays).toBeCloseTo(13, 6);
    expect(shortWindow.reasons.some((reason) => reason.includes("windowSpan"))).toBe(true);

    const unverifiedFallbacks = readyStore({
      count: 100,
      overridesFor: (index) =>
        index < 10
          ? {
              verified: false,
              invariantOk: false,
              decision: "fallback-v1",
              deltaBps: null,
              fallbackReason: "v2_transport_error",
            }
          : {},
    });
    const gate = evaluateJupiterV2PromotionGate(unverifiedFallbacks, { nowMs: NOW });
    expect(gate.stats.sampleCount).toBe(100);
    expect(gate.stats.quoteCount).toBe(90);
    expect(gate.criteria.sampleSize.pass).toBe(false);
    expect(gate.criteria.invariantPassRate.pass).toBe(true);
    expect(gate.criteria.invariantPassRate.failures).toBe(0);
    expect(gate.stats.fallbackReasons).toEqual([{ reason: "v2_transport_error", count: 10 }]);
    expect(gate.verdict).toBe("NOT_READY");
  });

  it("fails closed on any invariant failure while ignoring unverified transport fallbacks", () => {
    const withInvariantFailure = readyStore({
      count: 100,
      overridesFor: (index) =>
        index === 0
          ? {
              decision: "fallback-v1",
              invariantOk: false,
              deltaBps: null,
              violationCodes: ["disallowed_program"],
              fallbackReason: "disallowed_program",
            }
          : {},
    });
    const failed = evaluateJupiterV2PromotionGate(withInvariantFailure, { nowMs: NOW });
    expect(failed.verdict).toBe("NOT_READY");
    expect(failed.stats.invariantFailures).toBe(1);
    expect(failed.stats.invariantPassRate).toBeCloseTo(0.99, 6);
    expect(failed.criteria.invariantPassRate.pass).toBe(false);
    expect(failed.reasons.some((reason) => reason.includes("invariantPassRate"))).toBe(true);
    expect(failed.stats.fallbackReasons).toEqual([{ reason: "disallowed_program", count: 1 }]);

    const withTransportFallback = appendAll(
      [
        entry({
          at: NOW,
          decision: "fallback-v1",
          verified: false,
          invariantOk: false,
          deltaBps: null,
          fallbackReason: "v2_rate_limited",
        }),
      ],
      readyStore(),
    );
    const tolerated = evaluateJupiterV2PromotionGate(withTransportFallback, { nowMs: NOW });
    expect(tolerated.stats.invariantFailures).toBe(0);
    expect(tolerated.criteria.invariantPassRate.pass).toBe(true);
    expect(tolerated.criteria.fallbackRate.rate).toBeCloseTo(1 / 101, 6);
    expect(tolerated.verdict).toBe("READY");
  });

  it("bounds the fallback-v1 rate at 25% (inclusive) and reports reasons", () => {
    const atBoundary = readyStore({
      count: 100,
      overridesFor: (index) =>
        index < 25
          ? {
              decision: "fallback-v1",
              deltaBps: -10,
              fallbackReason: "lower_net_output",
            }
          : {},
    });
    const boundaryGate = evaluateJupiterV2PromotionGate(atBoundary, { nowMs: NOW });
    expect(boundaryGate.stats.fallbackRate).toBe(0.25);
    expect(boundaryGate.criteria.fallbackRate.pass).toBe(true);
    expect(boundaryGate.verdict).toBe("READY");

    const overBoundary = readyStore({
      count: 100,
      overridesFor: (index) =>
        index < 26
          ? {
              decision: "fallback-v1",
              deltaBps: -10,
              fallbackReason: "lower_net_output",
            }
          : {},
    });
    const overGate = evaluateJupiterV2PromotionGate(overBoundary, { nowMs: NOW });
    expect(overGate.stats.fallbackRate).toBeCloseTo(0.26, 6);
    expect(overGate.criteria.fallbackRate.pass).toBe(false);
    expect(overGate.verdict).toBe("NOT_READY");
    expect(overGate.stats.fallbackReasons).toEqual([{ reason: "lower_net_output", count: 26 }]);
  });

  it("requires strictly positive mean net delta, at least 100 delta samples, and win rate >= 50%", () => {
    const flat = evaluateJupiterV2PromotionGate(
      readyStore({ overridesFor: () => ({ deltaBps: 0 }) }),
      { nowMs: NOW },
    );
    expect(flat.stats.meanDeltaBps).toBe(0);
    expect(flat.stats.winRate).toBe(0);
    expect(flat.criteria.netImprovement.pass).toBe(false);
    expect(flat.verdict).toBe("NOT_READY");

    const unknownDeltas = evaluateJupiterV2PromotionGate(
      readyStore({ overridesFor: () => ({ deltaBps: null }) }),
      { nowMs: NOW },
    );
    expect(unknownDeltas.stats.deltaSampleCount).toBe(0);
    expect(unknownDeltas.criteria.netImprovement.known).toBe(false);
    expect(unknownDeltas.verdict).toBe("NOT_READY");

    const oneUnknown = evaluateJupiterV2PromotionGate(
      readyStore({
        overridesFor: (index) => (index === 0 ? { deltaBps: null } : {}),
      }),
      { nowMs: NOW },
    );
    expect(oneUnknown.stats.deltaSampleCount).toBe(99);
    expect(oneUnknown.criteria.netImprovement.known).toBe(true);
    expect(oneUnknown.criteria.netImprovement.pass).toBe(false);

    const lowWinRate = evaluateJupiterV2PromotionGate(
      readyStore({
        count: 100,
        overridesFor: (index) => ({ deltaBps: index < 49 ? 200 : -100 }),
      }),
      { nowMs: NOW },
    );
    expect(lowWinRate.stats.meanDeltaBps).toBeGreaterThan(0);
    expect(lowWinRate.stats.winRate).toBe(0.49);
    expect(lowWinRate.criteria.netImprovement.pass).toBe(false);
    expect(lowWinRate.verdict).toBe("NOT_READY");
  });
});

describe("prism jupiter-v2 report exposure", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-jupiter-v2-report-"));
    dbPath = join(dir, "prism.db");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function seedEvidence(store: JupiterV2ShadowEvidenceStore): void {
    createDatabase(dbPath).close();
    const db = new Database(dbPath);
    try {
      db.query("INSERT OR REPLACE INTO metadata (key, value, updated_at) VALUES (?, ?, ?)").run(
        JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD,
        serializeJupiterV2ShadowEvidence(store),
        NOW,
      );
    } finally {
      db.close();
    }
  }

  it("builds a READY report and human text from valid evidence", () => {
    const raw = serializeJupiterV2ShadowEvidence(readyStore());
    const report = buildJupiterV2ShadowReport({ rawEvidence: raw, nowMs: NOW });
    expect(report.liveV2ExecutionEnabled).toBe(false);
    expect(report.evidence).toMatchObject({
      present: true,
      status: "valid",
      storedEntries: 100,
      maxEntries: JUPITER_V2_SHADOW_EVIDENCE_MAX_ENTRIES,
      updatedAtMs: NOW,
    });
    expect(report.evidence.counters.totalRecorded).toBe(100);
    expect(report.promotion.verdict).toBe("READY");
    const text = formatJupiterV2ShadowReportText(report);
    expect(text).toContain("Jupiter Swap V2 shadow A/B report");
    expect(text).toContain("promotion verdict: READY");
    expect(text).toContain("minSamples=100");
    expect(text).toContain("minWindowDays=14");
    expect(text).toContain("sampleSize: PASS");
    expect(text).toContain("live V2 execution: blocked");
  });

  it("fails closed to NOT_READY when evidence is missing or malformed", () => {
    const missing = buildJupiterV2ShadowReport({ rawEvidence: null, nowMs: NOW });
    expect(missing.evidence.present).toBe(false);
    expect(missing.evidence.status).toBe("missing");
    expect(missing.promotion.verdict).toBe("NOT_READY");
    const missingText = formatJupiterV2ShadowReportText(missing);
    expect(missingText).toContain("promotion verdict: NOT_READY");
    expect(missingText).toContain("sampleSize: FAIL");
    expect(missingText).toContain("no shadow evidence recorded");

    const malformed = buildJupiterV2ShadowReport({ rawEvidence: "{oops", nowMs: NOW });
    expect(malformed.evidence.present).toBe(true);
    expect(malformed.evidence.status).toBe("invalid");
    expect(malformed.promotion.verdict).toBe("NOT_READY");
  });

  it("reads only the metadata row and returns null for missing DB/table without creating files", () => {
    expect(readJupiterV2ShadowEvidenceRaw(join(dir, "missing.db"))).toBeNull();
    const noTable = join(dir, "no-table.db");
    const db = new Database(noTable);
    db.exec("CREATE TABLE other (id INTEGER PRIMARY KEY)");
    db.close();
    expect(readJupiterV2ShadowEvidenceRaw(noTable)).toBeNull();
    seedEvidence(readyStore());
    const raw = readJupiterV2ShadowEvidenceRaw(dbPath);
    expect(raw).not.toBeNull();
    expect(parseJupiterV2ShadowEvidence(raw).status).toBe("valid");
  });

  it("CLI emits additive JSON + human output for READY evidence", () => {
    seedEvidence(readyStore());
    const json = runCli(["jupiter-v2", "report", "--json", "--db", dbPath]);
    expect(json.exitCode).toBe(0);
    // SAFETY: the CLI emits one JSON envelope; this test asserts its report fields.
    const envelope = JSON.parse(json.stdout) as {
      readonly ok: boolean;
      readonly evidence: { readonly storedEntries: number };
      readonly promotion: {
        readonly verdict: string;
        readonly thresholds: { readonly minSamples: number };
      };
      readonly liveV2ExecutionEnabled: boolean;
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.evidence.storedEntries).toBe(100);
    expect(envelope.promotion.verdict).toBe("READY");
    expect(envelope.promotion.thresholds.minSamples).toBe(100);
    expect(envelope.liveV2ExecutionEnabled).toBe(false);

    const human = runCli(["jupiter-v2", "report", "--db", dbPath]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("Jupiter Swap V2 shadow A/B report");
    expect(human.stdout).toContain("promotion verdict: READY");
    expect(human.stdout).toContain("sampleSize: PASS");
    expect(human.stdout).toContain("live V2 execution: blocked");
  });

  it("CLI reports NOT_READY for a fresh/missing DB and fails honestly on a broken schema", () => {
    const missing = runCli(["jupiter-v2", "report", "--json", "--db", join(dir, "absent.db")]);
    expect(missing.exitCode).toBe(0);
    // SAFETY: the CLI emits one JSON envelope; this test asserts its report fields.
    const envelope = JSON.parse(missing.stdout) as {
      readonly ok: boolean;
      readonly evidence: { readonly present: boolean; readonly status: string };
      readonly promotion: { readonly verdict: string };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.evidence.present).toBe(false);
    expect(envelope.evidence.status).toBe("missing");
    expect(envelope.promotion.verdict).toBe("NOT_READY");

    const human = runCli(["jupiter-v2", "report", "--db", join(dir, "absent.db")]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("promotion verdict: NOT_READY");
    expect(human.stdout).toContain("no shadow evidence recorded");

    const broken = join(dir, "broken.db");
    const db = new Database(broken);
    db.exec("CREATE TABLE metadata (other TEXT)");
    db.close();
    const failed = runCli(["jupiter-v2", "report", "--json", "--db", broken]);
    expect(failed.exitCode).toBe(1);
    // SAFETY: the CLI error envelope is one JSON object with ok/code fields.
    const errorEnvelope = JSON.parse(failed.stdout) as {
      readonly ok: boolean;
      readonly code: string;
    };
    expect(errorEnvelope.ok).toBe(false);
    expect(errorEnvelope.code).toBe("report_read_failed");
  });
});
