import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "../engine/db.js";
import {
  buildCalibrationHoldoutReport,
  loadCalibrationHoldoutSource,
  type CalibrationHoldoutOptions,
  type HoldoutSource,
} from "../engine/calibration-holdout.js";

const SCRIPT = join(
  fileURLToPath(new URL("..", import.meta.url)),
  "scripts",
  "calibration-holdout.ts",
);
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const DAY = 86_400_000;
const SPLIT = T0 + DAY;

interface SampleSpec {
  readonly id: string;
  readonly verdictAt: number;
  readonly closedAt: number;
  readonly pnl: number;
  readonly depositConfidence: number;
  readonly toxicFlow: number;
  readonly recoveryHold: number;
  readonly regimeStress: number;
  readonly judgments?: string;
}

const HOLDOUT_SAMPLES: readonly SampleSpec[] = [
  {
    id: "hold-1",
    verdictAt: SPLIT + 1 * 3_600_000,
    closedAt: T0 + 2 * DAY,
    pnl: 10,
    depositConfidence: 0.9,
    toxicFlow: 0.1,
    recoveryHold: 0.9,
    regimeStress: 0.1,
  },
  {
    id: "hold-2",
    verdictAt: SPLIT + 2 * 3_600_000,
    closedAt: T0 + 3 * DAY,
    pnl: -5,
    depositConfidence: 0.4,
    toxicFlow: 0.8,
    recoveryHold: 0.4,
    regimeStress: 0.8,
  },
  {
    id: "hold-3",
    verdictAt: SPLIT + 3 * 3_600_000,
    closedAt: T0 + 4 * DAY,
    pnl: 6,
    depositConfidence: 0.8,
    toxicFlow: 0.2,
    recoveryHold: 0.8,
    regimeStress: 0.2,
  },
  {
    id: "hold-4",
    verdictAt: SPLIT + 4 * 3_600_000,
    closedAt: T0 + 5 * DAY,
    pnl: -4,
    depositConfidence: 0.2,
    toxicFlow: 0.9,
    recoveryHold: 0.2,
    regimeStress: 0.9,
  },
  {
    id: "hold-5",
    verdictAt: SPLIT + 5 * 3_600_000,
    closedAt: T0 + 6 * DAY,
    pnl: -2,
    depositConfidence: 0.7,
    toxicFlow: 0.3,
    recoveryHold: 0.7,
    regimeStress: 0.3,
  },
];

const TRAIN_SAMPLES: readonly SampleSpec[] = [
  {
    id: "train-1",
    verdictAt: T0 + 2 * 3_600_000,
    closedAt: T0 + 6 * 3_600_000,
    pnl: 3,
    depositConfidence: 0.1,
    toxicFlow: 0.9,
    recoveryHold: 0.1,
    regimeStress: 0.9,
  },
  {
    id: "train-2",
    verdictAt: T0 + 8 * 3_600_000,
    closedAt: T0 + 12 * 3_600_000,
    pnl: -2,
    depositConfidence: 0.9,
    toxicFlow: 0.1,
    recoveryHold: 0.9,
    regimeStress: 0.1,
  },
  {
    id: "train-3",
    verdictAt: T0 + 14 * 3_600_000,
    closedAt: T0 + 18 * 3_600_000,
    pnl: 4,
    depositConfidence: 0.2,
    toxicFlow: 0.8,
    recoveryHold: 0.2,
    regimeStress: 0.8,
  },
];

const STRADDLER: SampleSpec = {
  id: "straddler",
  verdictAt: T0 + 23 * 3_600_000,
  closedAt: T0 + 2 * DAY,
  pnl: -100,
  depositConfidence: 0.99,
  toxicFlow: 0.99,
  recoveryHold: 0.99,
  regimeStress: 0.99,
};

function judgmentsFor(spec: SampleSpec): string {
  if (spec.judgments !== undefined) return spec.judgments;
  return JSON.stringify({
    depositPick: "spot",
    depositConfidence: spec.depositConfidence,
    toxicFlowNoul: spec.toxicFlow,
    recoveryHoldNoul: spec.recoveryHold,
    regimeStressNoul: spec.regimeStress,
  });
}

function insertPosition(db: Database, spec: SampleSpec, index: number, paper = false): void {
  db.run(
    `INSERT INTO positions (
       position_id, pool_address, position_pubkey, deposited_usd, current_value_usd,
       timestamp, closed_at, realized_pnl_usd, position_mode,
       cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd
     ) VALUES (?, ?, ?, 100, 100, ?, ?, ?, 'normal', 0, 0)`,
    [
      spec.id,
      `PoolCalib${index}111111111111111111111111111111`,
      paper ? null : `pubkey-${spec.id}`,
      spec.verdictAt - 3_600_000,
      spec.closedAt,
      spec.pnl,
    ],
  );
}

function insertVerdict(db: Database, spec: SampleSpec, index: number): void {
  db.run(
    `INSERT INTO systemone_verdicts (
       timestamp, pool_address, position_id, provider, model, contract_version,
       judgments_json, failure, from_cache, fees_measured, halve_applied, provider_attempted
     ) VALUES (?, ?, ?, 'cloudflare-workers-ai', 'clef-2', '2026-12-20.v3', ?, NULL, 0, 0, 0, 1)`,
    [
      spec.verdictAt,
      `PoolCalib${index}111111111111111111111111111111`,
      spec.id,
      judgmentsFor(spec),
    ],
  );
}

function insertSignal(
  db: Database,
  input: {
    readonly id: number;
    readonly timestamp: number;
    readonly outcomeAt: number;
    readonly pnl: number;
    readonly action?: string;
  },
): void {
  db.run(
    `INSERT INTO signal_snapshots (
       id, pool_address, timestamp, fee_il_ratio, volume_authenticity, bin_utilization,
       tvl_usd, tvl_velocity, volatility_stddev, bin_step, action, confidence,
       outcome_pnl_usd, outcome_recorded_at, position_mode,
       fee_il_known, volume_auth_known, bin_util_known
     ) VALUES (?, 'PoolSignal', ?, 1.5, 0.8, 0.5, 100000, 0, 1, 20, ?, 0.8, ?, ?, 'normal', 1, 1, 1)`,
    [input.id, input.timestamp, input.action ?? "ENTER", input.pnl, input.outcomeAt],
  );
}

function seedFixtureDb(dbPath: string): void {
  const db = createDatabase(dbPath);
  try {
    let index = 0;
    for (const spec of [...TRAIN_SAMPLES, ...HOLDOUT_SAMPLES, STRADDLER]) {
      index += 1;
      insertPosition(db, spec, index);
      insertVerdict(db, spec, index);
    }
    insertSignal(db, { id: 1, timestamp: T0 + 3_600_000, outcomeAt: T0 + 4 * 3_600_000, pnl: 4 });
    insertSignal(db, {
      id: 2,
      timestamp: T0 + 5 * 3_600_000,
      outcomeAt: T0 + 9 * 3_600_000,
      pnl: -3,
    });
    HOLDOUT_SAMPLES.forEach((spec, i) => {
      insertSignal(db, {
        id: 10 + i,
        timestamp: spec.verdictAt,
        outcomeAt: spec.closedAt,
        pnl: spec.pnl,
      });
    });
    insertSignal(db, {
      id: 99,
      timestamp: T0 + 10 * 3_600_000,
      outcomeAt: T0 + 2 * DAY,
      pnl: -50,
    });
  } finally {
    db.close();
  }
}

function options(overrides: Partial<CalibrationHoldoutOptions> = {}): CalibrationHoldoutOptions {
  return {
    minSamples: 3,
    filterThreshold: 0.5,
    trainFraction: 0.6,
    splitAtMs: SPLIT,
    nowMs: T0 + 10 * DAY,
    ...overrides,
  };
}

function emptySource(overrides: Partial<HoldoutSource> = {}): HoldoutSource {
  return {
    readable: true,
    reason: null,
    missingTables: [],
    closedPositions: [],
    verdicts: [],
    signalSnapshots: [],
    ...overrides,
  };
}

function sourceFromSpecs(specs: readonly SampleSpec[]): HoldoutSource {
  const closedPositions = specs.map((spec) => ({
    positionId: spec.id,
    openedAt: spec.verdictAt - 3_600_000,
    closedAt: spec.closedAt,
    realizedPnlUsd: spec.pnl,
    depositedUsd: 100,
    positionMode: "normal",
    isLive: true,
  }));
  const verdicts = specs.map((spec, index) => ({
    id: index + 1,
    timestamp: spec.verdictAt,
    positionId: spec.id,
    provider: "cloudflare-workers-ai",
    model: "clef-2",
    contractVersion: "2026-12-20.v3",
    judgmentsJson: judgmentsFor(spec),
    stressScore: null,
  }));
  return emptySource({ closedPositions, verdicts });
}

describe("calibration holdout math and no-leakage split", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "prism-calibration-holdout-"));
    dbPath = join(dir, "prism.db");
    seedFixtureDb(dbPath);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("computes exact holdout Brier, ECE and PF lift while purging straddlers", () => {
    const source = loadCalibrationHoldoutSource(dbPath);
    expect(source.readable).toBe(true);
    expect(source.closedPositions.length).toBe(9);
    expect(source.verdicts.length).toBe(9);
    expect(source.signalSnapshots.length).toBe(8);

    const report = buildCalibrationHoldoutReport(source, options());
    expect(report.ok).toBe(true);
    expect(report.calibrationReady).toBe(true);
    expect(report.split.method).toBe("explicit");
    expect(report.split.splitAtMs).toBe(SPLIT);
    expect(report.split.trainSamples).toBe(3);
    expect(report.split.holdoutSamples).toBe(5);
    expect(report.split.purgedSamples).toBe(1);
    expect(report.split.totalClosedSamples).toBe(9);
    expect(report.sources.liveClosedPositions).toBe(9);

    const deposit = report.questions.depositPick;
    expect(deposit.train).toEqual({ samples: 3, measured: 3 });
    expect(deposit.holdout.measured).toBe(5);
    expect(deposit.holdout.available).toBe(true);
    expect(deposit.holdout.brier).toBeCloseTo(0.148, 12);
    expect(deposit.holdout.ece).toBeCloseTo(0.32, 12);
    expect(deposit.holdout.reliability.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(5);
    expect(deposit.pfLift.available).toBe(true);
    expect(deposit.pfLift.baseline?.profitFactor).toBeCloseTo(16 / 11, 12);
    expect(deposit.pfLift.filtered?.profitFactor).toBeCloseTo(8, 12);
    expect(deposit.pfLift.profitFactorLift).toBeCloseTo(8 - 16 / 11, 12);
    expect(deposit.pfLift.netPnlUsdDelta).toBeCloseTo(9, 12);
    expect(deposit.pfLift.winRateDelta).toBeCloseTo(2 / 3 - 2 / 5, 12);

    const toxic = report.questions.toxicFlow;
    expect(toxic.holdout.brier).toBeCloseTo(0.118, 12);
    expect(toxic.holdout.ece).toBeCloseTo(0.26, 12);
    expect(toxic.pfLift.profitFactorLift).toBeCloseTo(8 - 16 / 11, 12);

    expect(report.questions.recoveryHold.holdout.brier).toBeCloseTo(0.148, 12);
    expect(report.questions.regimeStress.holdout.brier).toBeCloseTo(0.118, 12);
    expect(report.questions.regimeStress.outcomeBasis).toBe("realized_loss");
    expect(report.questions.depositPick.outcomeBasis).toBe("realized_win");

    const baseline = report.signalBaseline;
    expect(baseline.available).toBe(true);
    expect(baseline.trainSamples).toBe(2);
    expect(baseline.holdoutSamples).toBe(5);
    expect(baseline.purgedSamples).toBe(1);
    expect(baseline.holdout?.profitFactor).toBeCloseTo(16 / 11, 12);
    expect(baseline.holdout?.winRate).toBeCloseTo(2 / 5, 12);
  });

  it("is deterministic and unaffected by train/straddler predictions", () => {
    const source = loadCalibrationHoldoutSource(dbPath);
    const first = buildCalibrationHoldoutReport(source, options());
    const second = buildCalibrationHoldoutReport(source, options());
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));

    const tampered = sourceFromSpecs([
      ...TRAIN_SAMPLES,
      ...HOLDOUT_SAMPLES,
      STRADDLER,
    ]).closedPositions;
    const tamperedVerdicts = source.verdicts.map((verdict) =>
      verdict.positionId.startsWith("train-") || verdict.positionId === "straddler"
        ? {
            ...verdict,
            judgmentsJson: JSON.stringify({
              depositPick: "spot",
              depositConfidence: 0.01,
              toxicFlowNoul: 0.99,
              recoveryHoldNoul: 0.01,
              regimeStressNoul: 0.99,
            }),
          }
        : verdict,
    );
    const report = buildCalibrationHoldoutReport(
      emptySource({ closedPositions: tampered, verdicts: tamperedVerdicts }),
      options(),
    );
    expect(report.questions.depositPick.holdout.brier).toBeCloseTo(0.148, 12);
    expect(report.questions.toxicFlow.holdout.brier).toBeCloseTo(0.118, 12);
  });

  it("derives a timestamp split when no explicit split is passed", () => {
    const source = loadCalibrationHoldoutSource(dbPath);
    const report = buildCalibrationHoldoutReport(source, options({ splitAtMs: null }));
    expect(report.split.method).toBe("timestamp");
    expect(report.split.splitAtMs).not.toBeNull();
    expect(
      report.split.trainSamples + report.split.holdoutSamples + report.split.purgedSamples,
    ).toBe(9);
    expect(report.split.purgedSamples).toBeGreaterThanOrEqual(1);
  });

  it("fails closed on insufficient samples and unmeasured judgments", () => {
    const oneHoldout = sourceFromSpecs([HOLDOUT_SAMPLES[0]!]);
    const insufficient = buildCalibrationHoldoutReport(oneHoldout, options({ splitAtMs: SPLIT }));
    expect(insufficient.ok).toBe(false);
    expect(insufficient.code).toBe("insufficient_samples");
    expect(insufficient.questions.depositPick.holdout.available).toBe(false);
    expect(insufficient.questions.depositPick.holdout.reason).toBe("insufficient_holdout_samples");
    expect(insufficient.questions.depositPick.holdout.brier).toBeNull();
    expect(insufficient.failures).toContain("depositPick:insufficient_holdout_samples");

    const unmeasured = HOLDOUT_SAMPLES.map((spec) => ({ ...spec, judgments: "{}" }));
    const unknown = buildCalibrationHoldoutReport(
      sourceFromSpecs(unmeasured),
      options({ splitAtMs: SPLIT }),
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.code).toBe("unmeasured_judgments");
    expect(unknown.questions.depositPick.holdout.reason).toBe("unmeasured_judgments");
    expect(unknown.questions.depositPick.holdout.ece).toBeNull();
  });

  it("loader fails closed on a missing DB or missing tables", () => {
    const missing = loadCalibrationHoldoutSource(join(dir, "nope.db"));
    expect(missing.readable).toBe(false);
    expect(missing.reason).toBe("database not found");
    expect(buildCalibrationHoldoutReport(missing, options()).code).toBe("source_unavailable");

    const partialPath = join(dir, "partial.db");
    const partial = new Database(partialPath);
    partial.exec("CREATE TABLE positions (position_id TEXT)");
    partial.close();
    const partialSource = loadCalibrationHoldoutSource(partialPath);
    expect(partialSource.readable).toBe(false);
    expect(partialSource.missingTables).toEqual(["systemone_verdicts", "signal_snapshots"]);
    expect(buildCalibrationHoldoutReport(partialSource, options()).ok).toBe(false);
  });

  it("CLI emits JSON/human output and exit code reflects readiness", () => {
    const env = { ...process.env, NO_COLOR: "1" };
    const jsonRun = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "--db",
        dbPath,
        "--json",
        "--split-at",
        String(SPLIT),
        "--min-samples",
        "3",
        "--threshold",
        "0.5",
        "--now-ms",
        String(T0 + 10 * DAY),
      ],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(jsonRun.exitCode).toBe(0);
    // SAFETY: the CLI emits one JSON report object; this test asserts its fields.
    const parsed = JSON.parse(new TextDecoder().decode(jsonRun.stdout)) as {
      readonly ok: boolean;
      readonly questions: {
        readonly depositPick: { readonly holdout: { readonly brier: number } };
      };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.questions.depositPick.holdout.brier).toBeCloseTo(0.148, 12);

    const humanRun = Bun.spawnSync(
      [process.execPath, SCRIPT, "--db", dbPath, "--split-at", String(SPLIT), "--min-samples", "3"],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(humanRun.exitCode).toBe(0);
    expect(new TextDecoder().decode(humanRun.stdout)).toContain("READY");

    const notReady = Bun.spawnSync(
      [process.execPath, SCRIPT, "--db", dbPath, "--json", "--min-samples", "50"],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(notReady.exitCode).toBe(1);
    // SAFETY: the CLI emits one JSON failure report object.
    const failure = JSON.parse(new TextDecoder().decode(notReady.stdout)) as {
      readonly ok: boolean;
    };
    expect(failure.ok).toBe(false);

    const invalid = Bun.spawnSync(
      [process.execPath, SCRIPT, "--db", dbPath, "--json", "--threshold", "nonsense"],
      { env, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
    );
    expect(invalid.exitCode).toBe(1);
    // SAFETY: the CLI emits one JSON error object on invalid args.
    const invalidEnvelope = JSON.parse(new TextDecoder().decode(invalid.stdout)) as {
      readonly code: string;
    };
    expect(invalidEnvelope.code).toBe("invalid_args");
  });
});
