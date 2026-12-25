import { describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AUTORESEARCH_TUNABLE_KEYS,
  loadAutoresearchSamples,
  runAutoresearch,
  type AutoresearchOptions,
  type AutoresearchSample,
} from "../engine/autoresearch.js";
import { createDatabase } from "../engine/db.js";

const SCRIPT = join(fileURLToPath(new URL("..", import.meta.url)), "scripts", "autoresearch.ts");
const DAY = 86_400_000;
const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const NOW = T0 + 40 * DAY;

const BASELINE_PROFILE = new Map<string, string>([
  ["PAPER_TRADING", "true"],
  ["MIN_FEE_IL_RATIO", "1.2"],
  ["VOLUME_AUTH_THRESHOLD", "0.7"],
  ["CONFIDENCE_THRESHOLD", "0.65"],
  ["MIN_POOL_TVL_USD", "50000"],
]);

function syntheticSamples(count = 30): readonly AutoresearchSample[] {
  const samples: AutoresearchSample[] = [];
  for (let day = 0; day < count; day += 1) {
    const winner = day % 2 === 0;
    samples.push({
      id: day + 1,
      timestamp: T0 + day * DAY,
      outcomeRecordedAt: T0 + (day + 2) * DAY,
      pnlUsd: winner ? 5 : -2,
      feeIlRatio: winner ? 2.0 : 1.25,
      volumeAuthenticity: winner ? 0.85 : 0.72,
      binUtilization: winner ? 0.6 : 0.35,
      confidence: winner ? 0.9 : 0.7,
      tvlUsd: winner ? 100_000 : 60_000,
      feeIlKnown: true,
      volumeAuthKnown: true,
      binUtilKnown: true,
    });
  }
  return samples;
}

function options(overrides: Partial<AutoresearchOptions> = {}): AutoresearchOptions {
  return {
    seed: 7,
    maxIterations: 16,
    windows: 3,
    minWindowSamples: 5,
    minTotalSamples: 20,
    nowMs: NOW,
    ...overrides,
  };
}

function insertSnapshot(db: Database, sample: AutoresearchSample, index: number): void {
  db.run(
    `INSERT INTO signal_snapshots (
       id, pool_address, timestamp, fee_il_ratio, volume_authenticity, bin_utilization,
       tvl_usd, tvl_velocity, volatility_stddev, bin_step, action, confidence,
       outcome_pnl_usd, outcome_recorded_at, position_mode,
       fee_il_known, volume_auth_known, bin_util_known
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, 20, 'ENTER', ?, ?, ?, 'normal', ?, ?, ?)`,
    [
      sample.id,
      `PoolAuto${index}`,
      sample.timestamp,
      sample.feeIlRatio,
      sample.volumeAuthenticity,
      sample.binUtilization,
      sample.tvlUsd,
      sample.confidence,
      sample.pnlUsd,
      sample.outcomeRecordedAt,
      sample.feeIlKnown ? 1 : 0,
      sample.volumeAuthKnown ? 1 : 0,
      sample.binUtilKnown ? 1 : 0,
    ],
  );
}

describe("autoresearch safety constraints", () => {
  it("accepts only stricter tunable thresholds and rejects any safety relaxation", () => {
    const report = runAutoresearch({
      baselineValues: BASELINE_PROFILE,
      samples: syntheticSamples(30),
      options: options(),
      extraCandidates: [
        { id: "loosen-fee", proposedValues: new Map([["MIN_FEE_IL_RATIO", "1.0"]]) },
        { id: "loosen-auth", proposedValues: new Map([["VOLUME_AUTH_THRESHOLD", "0.6"]]) },
        { id: "disable-paper", proposedValues: new Map([["PAPER_TRADING", "false"]]) },
        { id: "disable-il", proposedValues: new Map([["IL_PROTECTION_ENABLED", "false"]]) },
        { id: "untunable", proposedValues: new Map([["MAX_DAILY_DRAWDOWN_PCT", "10"]]) },
        { id: "ceiling", proposedValues: new Map([["VOLUME_AUTH_THRESHOLD", "0.95"]]) },
        { id: "unknown", proposedValues: new Map([["BOGUS_KEY", "1"]]) },
        { id: "valid-stricter", proposedValues: new Map([["MIN_FEE_IL_RATIO", "1.6"]]) },
      ],
    });
    const rulesById = new Map(
      report.candidates.rejected.map((entry) => [entry.id, entry.violations.map((v) => v.rule)]),
    );
    expect(rulesById.get("loosen-fee")).toContain("safety_floor_relaxed");
    expect(rulesById.get("loosen-auth")).toContain("safety_floor_relaxed");
    expect(rulesById.get("disable-paper")).toContain("safety_switch_disabled");
    expect(rulesById.get("disable-il")).toContain("safety_switch_disabled");
    expect(rulesById.get("untunable")).toContain("untunable_key");
    expect(rulesById.get("ceiling")).toContain("constraint_ceiling_exceeded");
    expect(rulesById.get("unknown")).toContain("unknown_key");
    expect(rulesById.has("valid-stricter")).toBe(false);
    expect(report.candidates.evaluated).toBeGreaterThan(report.candidates.generated);

    const badBaseline = runAutoresearch({
      baselineValues: new Map([
        ["PAPER_TRADING", "true"],
        ["MIN_FEE_IL_RATIO", "0.5"],
      ]),
      samples: syntheticSamples(30),
      options: options(),
    });
    expect(badBaseline.ok).toBe(false);
    expect(badBaseline.code).toBe("invalid_baseline");
    expect(badBaseline.failures.join(" ")).toContain("safety_floor_relaxed");
  });

  it("bounds candidate generation and is deterministic for a seed", () => {
    const first = runAutoresearch({
      baselineValues: BASELINE_PROFILE,
      samples: syntheticSamples(30),
      options: options({ seed: 11, maxIterations: 8 }),
    });
    const second = runAutoresearch({
      baselineValues: BASELINE_PROFILE,
      samples: syntheticSamples(30),
      options: options({ seed: 11, maxIterations: 8 }),
    });
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    expect(first.candidates.generated).toBeLessThanOrEqual(8);
    expect(first.candidates.evaluated).toBeLessThanOrEqual(8);
    expect(first.folds.length).toBe(2);
    expect(first.source.eligibleSamples).toBe(30);
    for (const fold of first.folds) {
      expect(fold.selectedCandidateId).not.toBeNull();
    }
  });
});

describe("autoresearch walk-forward loop", () => {
  // oxlint-disable-next-line complexity -- end-to-end assertion bundle over the fold report.
  it("validates candidates strictly out-of-sample, purges look-ahead, and rejects unsafe extras", () => {
    const report = runAutoresearch({
      baselineValues: BASELINE_PROFILE,
      samples: syntheticSamples(30),
      options: options(),
      extraCandidates: [
        { id: "unsafe-loosen", proposedValues: new Map([["MIN_FEE_IL_RATIO", "0.9"]]) },
        { id: "unsafe-switch", proposedValues: new Map([["PAPER_TRADING", "false"]]) },
      ],
    });
    expect(report.ok).toBe(true);
    expect(report.code).toBeNull();
    expect(report.source.eligibleSamples).toBe(30);
    expect(report.folds.length).toBe(2);
    expect(report.folds[0]?.testStartMs).toBe(T0 + 10 * DAY);
    expect(report.folds[1]?.testStartMs).toBe(T0 + 20 * DAY);
    expect(report.folds[0]!.testStartMs).toBeLessThan(report.folds[1]!.testStartMs);
    expect(report.folds[0]!.testSampleCount).toBe(10);
    expect(report.folds[1]!.testSampleCount).toBe(10);
    // Train outcomes recorded after the test start are purged, never leaked.
    expect(report.folds[0]!.purgedTrainSampleCount).toBeGreaterThan(0);
    expect(report.folds[1]!.purgedTrainSampleCount).toBeGreaterThan(0);
    expect(report.folds.every((fold) => fold.selectedCandidateId !== null)).toBe(true);
    expect(report.folds.every((fold) => fold.selectedCandidateId !== "baseline")).toBe(true);

    expect(report.candidates.rejected.map((entry) => entry.id)).toEqual([
      "unsafe-loosen",
      "unsafe-switch",
    ]);
    expect(report.candidates.rejected[0]?.violations[0]?.rule).toBe("safety_floor_relaxed");
    expect(report.candidates.rejected[1]?.violations[0]?.rule).toBe("safety_switch_disabled");

    expect(report.outOfSample.beatsBaseline).toBe(true);
    expect(report.outOfSample.netPnlUsdDelta).toBeGreaterThan(0);
    expect(report.outOfSample.selectedMetrics?.count).toBeGreaterThan(0);
    expect(report.recommendation).not.toBeNull();
    expect(report.recommendation?.changes.length).toBeGreaterThan(0);
    for (const change of report.recommendation?.changes ?? []) {
      expect(AUTORESEARCH_TUNABLE_KEYS).toContain(change.key);
      expect(change.to).toBeGreaterThan(change.from);
    }
    expect(report.autoApplied).toBe(false);
    expect(report.profileWrites).toEqual([]);

    const repeat = runAutoresearch({
      baselineValues: BASELINE_PROFILE,
      samples: syntheticSamples(30),
      options: options(),
      extraCandidates: [
        { id: "unsafe-loosen", proposedValues: new Map([["MIN_FEE_IL_RATIO", "0.9"]]) },
        { id: "unsafe-switch", proposedValues: new Map([["PAPER_TRADING", "false"]]) },
      ],
    });
    expect(repeat).toEqual(report);
    expect(JSON.stringify(repeat)).toBe(JSON.stringify(report));
  });

  it("fails closed on insufficient samples, unknown provenance, or unreadable source", () => {
    const empty = runAutoresearch({
      baselineValues: BASELINE_PROFILE,
      samples: [],
      options: options(),
    });
    expect(empty.ok).toBe(false);
    expect(empty.code).toBe("insufficient_samples");
    expect(empty.folds).toEqual([]);

    const unknownProvenance = syntheticSamples(30).map((sample) => ({
      ...sample,
      feeIlKnown: false,
    }));
    const unknown = runAutoresearch({
      baselineValues: BASELINE_PROFILE,
      samples: unknownProvenance,
      options: options(),
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.code).toBe("insufficient_samples");
    expect(unknown.source.excludedUnknownProvenance).toBe(30);

    const unreadable = runAutoresearch({
      baselineValues: BASELINE_PROFILE,
      samples: syntheticSamples(30),
      options: options(),
      sourceReadable: false,
      sourceReason: "database not found",
    });
    expect(unreadable.ok).toBe(false);
    expect(unreadable.code).toBe("source_unavailable");
    expect(unreadable.failures.join(" ")).toContain("database not found");
  });

  it("loader and CLI run end-to-end, write only the requested artifact, and never edit the profile", () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-autoresearch-"));
    const dbPath = join(dir, "prism.db");
    const profilePath = join(dir, "profile.toml");
    const artifactPath = join(dir, "artifact.json");
    try {
      const db = createDatabase(dbPath);
      try {
        syntheticSamples(30).forEach((sample, index) => insertSnapshot(db, sample, index));
      } finally {
        db.close();
      }
      const profileText =
        "# prism-config-version: 2\nPAPER_TRADING = true\nMIN_FEE_IL_RATIO = 1.2\n" +
        "VOLUME_AUTH_THRESHOLD = 0.7\nCONFIDENCE_THRESHOLD = 0.65\nMIN_POOL_TVL_USD = 50000\n";
      writeFileSync(profilePath, profileText, "utf8");

      const loaded = loadAutoresearchSamples(dbPath);
      expect(loaded.readable).toBe(true);
      expect(loaded.samples.length).toBe(30);

      const result = Bun.spawnSync(
        [
          process.execPath,
          SCRIPT,
          "--db",
          dbPath,
          "--profile",
          profilePath,
          "--seed",
          "7",
          "--iterations",
          "8",
          "--windows",
          "3",
          "--min-window-samples",
          "5",
          "--min-total-samples",
          "20",
          "--out",
          artifactPath,
          "--json",
          "--now-ms",
          String(NOW),
        ],
        { env: { ...process.env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
      );
      expect(result.exitCode).toBe(0);
      const stdout = new TextDecoder().decode(result.stdout);
      // SAFETY: the CLI emits one JSON report object.
      const parsed = JSON.parse(stdout) as {
        readonly ok: boolean;
        readonly autoApplied: boolean;
        readonly profileWrites: readonly string[];
        readonly recommendation: unknown;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.autoApplied).toBe(false);
      expect(parsed.profileWrites).toEqual([]);
      expect(parsed.recommendation).not.toBeNull();
      expect(readFileSync(artifactPath, "utf8")).toBe(
        `${JSON.stringify(JSON.parse(stdout), null, 2)}\n`,
      );
      expect(readFileSync(profilePath, "utf8")).toBe(profileText);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
