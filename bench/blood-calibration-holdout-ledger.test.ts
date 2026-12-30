/**
 * Calibration holdout ledger read: the Blood `calibration-holdout-ledger`
 * subcommand (read-only `bsqlite`) is the primary path behind
 * `loadCalibrationHoldoutSource`; the TypeScript ledger read is the fallback on
 * kernel outage and the parity oracle.
 *
 * Both paths must produce byte-identical report JSON over the fixture and over
 * a seeded ledger carrying verdicts and signal snapshots.
 */
import { Database } from "bun:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildCalibrationHoldoutReport,
  loadCalibrationHoldoutSource,
} from "../engine/calibration-holdout.js";
import {
  LEDGER_FIXTURE_REL,
  calibrationHoldoutLedgerParityDiffs,
} from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

const OPTIONS = {
  minSamples: 1,
  filterThreshold: 0.5,
  trainFraction: 0.6,
  splitAtMs: 1_700_000_150_000,
  nowMs: 1_700_001_000_000,
} as const;

function seededDb() {
  const dir = mkdtempSync(join(tmpdir(), "blood-calibration-holdout-"));
  const dbPath = join(dir, "ledger.sqlite");
  copyFileSync(FIXTURE, dbPath);
  const db = new Database(dbPath);
  try {
    db.query(
      `INSERT INTO systemone_verdicts (
         timestamp, pool_address, position_id, provider, model, contract_version,
         judgments_json, stress_score, failure
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      1_700_000_000_000,
      "pool-a",
      "pos-1",
      "provider",
      "model",
      "1.0.0",
      JSON.stringify({
        depositPick: { confidence: 0.8 },
        toxicFlow: { confidence: 0.2 },
      }),
      0.25,
      null,
    );
    db.query(
      `INSERT INTO signal_snapshots (
         pool_address, timestamp, fee_il_ratio, volume_authenticity, bin_utilization,
         tvl_usd, tvl_velocity, volatility_stddev, bin_step, action, confidence,
         outcome_pnl_usd, outcome_recorded_at, position_mode,
         fee_il_known, volume_auth_known, bin_util_known
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "pool-a",
      1_700_000_010_000,
      0.25,
      0.9,
      0.75,
      12_500.5,
      0.1,
      0.2,
      100,
      "ENTER",
      0.7,
      0.10000000000000002,
      1_700_000_020_000,
      "normal",
      1,
      1,
      0,
    );
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

function reportJson(dbPath: string, deps: { readonly binary?: string | null }): string {
  return JSON.stringify(
    buildCalibrationHoldoutReport(loadCalibrationHoldoutSource(dbPath, deps), OPTIONS),
  );
}

describe("calibration-holdout ledger read (TS fallback)", () => {
  it("reads the fixture ledger when the Blood binary is unavailable", () => {
    const source = loadCalibrationHoldoutSource(FIXTURE, { binary: null });
    expect(source.readable).toBe(true);
    expect(source.closedPositions.length).toBeGreaterThan(0);
  });

  it("reports missing tables without the kernel", () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-calibration-holdout-missing-"));
    try {
      const dbPath = join(dir, "partial.sqlite");
      const db = new Database(dbPath);
      try {
        db.exec("CREATE TABLE positions (position_id TEXT)");
      } finally {
        db.close();
      }
      const source = loadCalibrationHoldoutSource(dbPath, { binary: null });
      expect(source.readable).toBe(false);
      expect(source.missingTables).toEqual(["systemone_verdicts", "signal_snapshots"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back when the Blood binary fails or emits garbage", () => {
    const { dir, dbPath } = seededDb();
    const binDir = mkdtempSync(join(tmpdir(), "blood-calibration-holdout-broken-"));
    try {
      const broken = join(binDir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const garbage = join(binDir, "garbage-kernel");
      writeFileSync(garbage, '#!/bin/sh\nprintf "not-json" > "$3"\n');
      chmodSync(garbage, 0o755);
      const fallback = reportJson(dbPath, { binary: null });
      expect(reportJson(dbPath, { binary: broken })).toBe(fallback);
      expect(reportJson(dbPath, { binary: garbage })).toBe(fallback);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(bloodBinary === null)("calibration-holdout ledger read (Blood primary)", () => {
  it("reads the seeded rows and preserves full double precision", () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = seededDb();
    try {
      const source = loadCalibrationHoldoutSource(dbPath, { binary: bloodBinary });
      expect(source.readable).toBe(true);
      expect(source.verdicts).toHaveLength(1);
      expect(source.signalSnapshots).toHaveLength(1);
      expect(source.signalSnapshots[0]?.pnlUsd).toBe(0.10000000000000002);
      expect(source.signalSnapshots[0]?.feeIlKnown).toBe(true);
      expect(source.signalSnapshots[0]?.binUtilKnown).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits byte-identical report JSON to the TypeScript read and leaves the ledger untouched", () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = seededDb();
    try {
      for (const path of [FIXTURE, dbPath]) {
        const before = readFileSync(path);
        expect(reportJson(path, { binary: bloodBinary })).toBe(reportJson(path, { binary: null }));
        expect(readFileSync(path).equals(before)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits the same calibration-holdout-ledger document as the TS oracle", () => {
    if (bloodBinary === null) return;
    expect(calibrationHoldoutLedgerParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
    const { dir, dbPath } = seededDb();
    try {
      expect(calibrationHoldoutLedgerParityDiffs(bloodBinary, dbPath)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
