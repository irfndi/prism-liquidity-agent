// Parity family: read-only SQLite ledger prototype (`native/blood/ledger_parity.blood`).
//
// The Blood binary opens the committed synthetic ledger fixture read-only with
// bsqlite and emits the aggregate JSON document; the TS oracle runs the same
// four queries through bun:sqlite. Both documents are canonicalized (sorted keys,
// no whitespace) and compared section by section. The reported mismatch count is
// the number of differing document sections.
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Diff } from "./parity-types.js";
import { JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD } from "../../engine/jupiter-v2-evidence.js";
import {
  canonicalLedgerSections,
  ledgerParityDocSchema,
  readLedgerParity,
  type LedgerParityDoc,
} from "./oracle-ledger-parity.js";
import {
  canonicalLedgerAuditDocument,
  ledgerAuditDocSchema,
  readLedgerAuditDoc,
  type LedgerAuditDoc,
} from "./oracle-ledger-audit.js";
import {
  canonicalForensicsLedgerDocument,
  forensicsLedgerDocSchema,
  readForensicsLedgerDoc,
  type ForensicsLedgerDoc,
} from "./oracle-forensics-ledger.js";
import {
  auditReplayLedgerDocSchema,
  canonicalAuditReplayLedgerDocument,
  readAuditReplayLedgerDoc,
  type AuditReplayLedgerDoc,
} from "./oracle-audit-replay-ledger.js";
import {
  canonicalPaperDriftLedgerDocument,
  paperDriftLedgerDocSchema,
  readPaperDriftLedgerDoc,
  type PaperDriftLedgerDoc,
} from "./oracle-paper-drift-ledger.js";
import {
  canonicalHarnessLedgerSnapshotDocument,
  harnessLedgerSnapshotDocSchema,
  readHarnessLedgerSnapshotDoc,
  type HarnessLedgerSnapshotDoc,
} from "./oracle-harness-ledger-snapshot.js";
import {
  canonicalStrategyScorecardLedgerDocument,
  readStrategyScorecardLedgerDoc,
  strategyScorecardLedgerDocSchema,
  type StrategyScorecardLedgerDoc,
} from "./oracle-strategy-scorecard-ledger.js";
import {
  canonicalReportLedgerDocument,
  canonicalReportSnapshotsDocument,
  readReportLatestSnapshotsDoc,
  readReportLedgerDoc,
  readReportSnapshotsDoc,
  reportLedgerDocSchema,
  reportSnapshotsDocSchema,
  type ReportLedgerDoc,
  type ReportSnapshotsDoc,
} from "./oracle-report-ledger.js";
import {
  canonicalJupiterV2EvidenceDocument,
  jupiterV2EvidenceDocSchema,
  readJupiterV2EvidenceDoc,
  type JupiterV2EvidenceDoc,
} from "./oracle-jupiter-v2-evidence.js";
import {
  calibrationHoldoutLedgerDocSchema,
  canonicalCalibrationHoldoutLedgerDocument,
  readCalibrationHoldoutLedgerDoc,
  type CalibrationHoldoutLedgerDoc,
} from "./oracle-calibration-holdout-ledger.js";
import {
  canonicalPromotionReadinessLedgerDocument,
  promotionReadinessLedgerDocSchema,
  readPromotionReadinessLedgerDoc,
  type PromotionReadinessLedgerDoc,
} from "./oracle-promotion-readiness-ledger.js";
import {
  canonicalTaxExportLedgerDocument,
  readTaxExportLedgerDoc,
  taxExportLedgerDocSchema,
  type TaxExportLedgerDoc,
} from "./oracle-tax-export-ledger.js";
import {
  canonicalVenueScorecardDammLedgerDocument,
  canonicalVenueScorecardLedgerDocument,
  readVenueScorecardDammLedgerDoc,
  readVenueScorecardLedgerDoc,
  venueScorecardDammLedgerDocSchema,
  venueScorecardLedgerDocSchema,
  type VenueScorecardDammLedgerDoc,
  type VenueScorecardLedgerDoc,
} from "./oracle-venue-scorecard-ledger.js";
import {
  canonicalEpochAttributionLedgerDocument,
  epochAttributionLedgerDocSchema,
  readEpochAttributionLedgerDoc,
  type EpochAttributionLedgerDoc,
} from "./oracle-epoch-attribution-ledger.js";

export const LEDGER_FIXTURE_REL = "bench/fixtures/ledger-parity-fixture.sqlite";

/** Compare a Blood ledger-parity JSON document against the TS oracle document. */
export function ledgerParityDiffs(docText: string, want: LedgerParityDoc): Diff[] {
  const parsed = ledgerParityDocSchema.safeParse(JSON.parse(docText));
  if (!parsed.success) {
    return [`blood output failed the ledger schema: ${parsed.error.message}`];
  }
  const gotSections = new Map(canonicalLedgerSections(parsed.data));
  const diffs: Diff[] = [];
  for (const [section, wantText] of canonicalLedgerSections(want)) {
    const gotText = gotSections.get(section);
    if (gotText !== wantText) {
      diffs.push(`${section}: blood ${gotText ?? "missing"} ts ${wantText}`);
    }
  }
  return diffs;
}

/** Run the Blood binary over the fixture and diff it against the TS oracle. */
export function ledgerParityPixtureDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-ledger-parity-"));
  const out = join(dir, "results.json");
  execFileSync(bin, ["ledger-parity", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  const want = readLedgerParity(dbPath);
  return ledgerParityDiffs(docText, want);
}

/** Compare a Blood ledger-audit document against the TS oracle document. */
export function ledgerAuditDiffs(docText: string, want: LedgerAuditDoc): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = ledgerAuditDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the ledger-audit schema: ${parsed.error.message}`];
  }
  const got: LedgerAuditDoc = parsed.data;
  const diffs: Diff[] = [];
  if (got.rows.length !== want.rows.length) {
    diffs.push(`row count: blood ${got.rows.length} ts ${want.rows.length}`);
  }
  const shared = Math.min(got.rows.length, want.rows.length);
  for (let i = 0; i < shared; i += 1) {
    const gotRow = got.rows[i];
    const wantRow = want.rows[i];
    if (gotRow === undefined || wantRow === undefined) continue;
    const gotText = canonicalLedgerAuditDocument({ rows: [gotRow] });
    const wantText = canonicalLedgerAuditDocument({ rows: [wantRow] });
    if (gotText !== wantText) diffs.push(`row ${i}: blood ${gotText} ts ${wantText}`);
  }
  return diffs;
}

/** Run the Blood ledger-audit subcommand over a database and diff it against the TS oracle. */
export function ledgerAuditParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-ledger-audit-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["ledger-audit", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  return ledgerAuditDiffs(docText, readLedgerAuditDoc(dbPath));
}

/** Compare a Blood forensics-ledger document against the TS oracle document. */
export function forensicsLedgerDiffs(docText: string, want: ForensicsLedgerDoc): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = forensicsLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the forensics-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalForensicsLedgerDocument(parsed.data);
  const wantText = canonicalForensicsLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood forensics-ledger subcommand over a database and diff it against the TS oracle. */
export function forensicsLedgerParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-forensics-ledger-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["forensics-ledger", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  return forensicsLedgerDiffs(docText, readForensicsLedgerDoc(dbPath));
}

/** Compare a Blood strategy-scorecard-ledger document against the TS oracle document. */
export function strategyScorecardLedgerDiffs(
  docText: string,
  want: StrategyScorecardLedgerDoc,
): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = strategyScorecardLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the strategy-scorecard-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalStrategyScorecardLedgerDocument(parsed.data);
  const wantText = canonicalStrategyScorecardLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood strategy-scorecard-ledger subcommand over a database and diff it against the TS oracle. */
export function strategyScorecardLedgerParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-strategy-scorecard-ledger-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["strategy-scorecard-ledger", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  return strategyScorecardLedgerDiffs(docText, readStrategyScorecardLedgerDoc(dbPath));
}

/** Compare a Blood venue-scorecard-ledger document against the TS oracle document. */
export function venueScorecardLedgerDiffs(docText: string, want: VenueScorecardLedgerDoc): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = venueScorecardLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the venue-scorecard-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalVenueScorecardLedgerDocument(parsed.data);
  const wantText = canonicalVenueScorecardLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood venue-scorecard-ledger subcommand over a database and diff it against the TS oracle. */
export function venueScorecardLedgerParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-venue-scorecard-ledger-parity-"));
  try {
    const out = join(dir, "rows.json");
    execFileSync(bin, ["venue-scorecard-ledger", dbPath, out], {
      encoding: "utf8",
      timeout: 120_000,
      stdio: "pipe",
    });
    const docText = readFileSync(out, "utf8");
    return venueScorecardLedgerDiffs(docText, readVenueScorecardLedgerDoc(dbPath));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Compare a Blood venue-scorecard-damm-ledger document against the TS oracle document. */
export function venueScorecardDammLedgerDiffs(
  docText: string,
  want: VenueScorecardDammLedgerDoc,
): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = venueScorecardDammLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the venue-scorecard-damm-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalVenueScorecardDammLedgerDocument(parsed.data);
  const wantText = canonicalVenueScorecardDammLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Build a tiny synthetic `ops/damm-recorder.ts` capture for the DAMM ledger parity check. */
export function writeDammRecorderParityFixture(path: string): string {
  const db = new Database(path);
  try {
    db.exec(`
      CREATE TABLE pools (
        address TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at_ms INTEGER,
        token0_mint TEXT,
        token1_mint TEXT,
        first_seen_ms INTEGER NOT NULL,
        last_seen_ms INTEGER NOT NULL,
        gecko_reserve_usd REAL,
        gecko_volume_24h_usd REAL,
        dex_liquidity_usd REAL,
        fee_rate_ppm INTEGER,
        dex_price_usd REAL
      );
      CREATE TABLE bars (
        pool TEXT NOT NULL REFERENCES pools(address) ON DELETE CASCADE,
        ts_sec INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume_usd REAL NOT NULL,
        fees_usd REAL,
        PRIMARY KEY (pool, ts_sec)
      );
    `);
    const insertPool = db.prepare(
      `INSERT INTO pools (address, name, created_at_ms, first_seen_ms, last_seen_ms,
         dex_liquidity_usd, fee_rate_ppm)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPool.run("damm-pool-1", "DAMM/SOL", 1_700_000_000_000, 1, 2, 50_000, 4_000);
    insertPool.run("damm-pool-2", "DAMM2/SOL", null, 1, 2, null, null);
    const insertBar = db.prepare(
      `INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd, fees_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertBar.run("damm-pool-1", 1_700_000_000, 1.0, 1.1, 0.9, 1.05, 12_345.5, 12.5);
    insertBar.run("damm-pool-1", 1_700_003_600, 1.05, 1.2, 1.0, 1.1, 8_000, null);
    insertBar.run("damm-pool-2", 1_700_000_000, 2.0, 2.1, 1.9, 2.05, 500, null);
  } finally {
    db.close();
  }
  return path;
}

/** Run the Blood venue-scorecard-damm-ledger subcommand over a capture and diff it against the TS oracle. */
export function venueScorecardDammLedgerParityDiffs(bin: string, dbPath?: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-venue-scorecard-damm-parity-"));
  try {
    const capturePath = dbPath ?? writeDammRecorderParityFixture(join(dir, "damm.sqlite"));
    const out = join(dir, "rows.json");
    execFileSync(bin, ["venue-scorecard-damm-ledger", capturePath, out], {
      encoding: "utf8",
      timeout: 120_000,
      stdio: "pipe",
    });
    const docText = readFileSync(out, "utf8");
    return venueScorecardDammLedgerDiffs(docText, readVenueScorecardDammLedgerDoc(capturePath));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Compare a Blood epoch-attribution-ledger document against the TS oracle document. */
export function epochAttributionLedgerDiffs(
  docText: string,
  want: EpochAttributionLedgerDoc,
): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = epochAttributionLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the epoch-attribution-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalEpochAttributionLedgerDocument(parsed.data);
  const wantText = canonicalEpochAttributionLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Build a tiny synthetic ledger with deploy/config metadata, closes and EXIT audit rows. */
export function writeEpochAttributionParityFixture(path: string): string {
  const db = new Database(path);
  try {
    db.exec(`
      CREATE TABLE metadata (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at INTEGER
      );
      CREATE TABLE positions (
        position_id TEXT PRIMARY KEY,
        pool_address TEXT,
        timestamp REAL,
        closed_at REAL,
        paper_exited_at REAL,
        realized_pnl_usd REAL,
        cumulative_fees_claimed_usd REAL
      );
      CREATE TABLE audit (
        id TEXT PRIMARY KEY,
        position_id TEXT,
        action TEXT,
        reasoning TEXT,
        timestamp REAL,
        executed INTEGER
      );
    `);
    const insertMetadata = db.prepare(
      "INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)",
    );
    const t0 = 1_700_000_000_000;
    insertMetadata.run(
      "deploy_epoch:e1",
      JSON.stringify({
        epochId: "e1",
        prismVersion: "0.31.2",
        gitSha: "abc1234",
        bundleSha: null,
        startedAtMs: t0,
      }),
      t0,
    );
    insertMetadata.run(
      "deploy_epoch:e2",
      JSON.stringify({
        epochId: "e2",
        prismVersion: "0.31.3",
        gitSha: "def5678",
        bundleSha: "bundle-sha",
        startedAtMs: t0 + 10_800_000,
      }),
      t0 + 10_800_000,
    );
    insertMetadata.run("deploy_epoch:broken", "not json", t0 + 20_000_000);
    insertMetadata.run(
      "config_history:c1",
      JSON.stringify({
        id: "c1",
        timestamp: t0,
        appliedAt: t0,
        prismVersion: "0.31.2",
        configVersion: 2,
        configHash: "a".repeat(64),
        source: "baseline",
        label: "initial config snapshot",
        changes: [{ key: "SCAN_INTERVAL_MS", from: null, to: "60000" }],
        snapshot: { SCAN_INTERVAL_MS: "60000", HELIUS_API_KEY: "secret-value" },
      }),
      t0,
    );
    insertMetadata.run(
      "config_history:c2",
      JSON.stringify({
        id: "c2",
        timestamp: t0 + 3_600_000,
        appliedAt: t0 + 3_600_000,
        prismVersion: "0.31.2",
        configVersion: 2,
        configHash: "b".repeat(64),
        source: "manual-edit",
        label: null,
        changes: [{ key: "MIN_POOL_TVL_USD", from: "5000", to: "10000" }],
        snapshot: {
          SCAN_INTERVAL_MS: "60000",
          MIN_POOL_TVL_USD: "10000",
          CUSTOM_NOTE: "sk-aaaaaaaaaaaaaaaaaaaaaaaa",
        },
      }),
      t0 + 3_600_000,
    );
    insertMetadata.run(
      "config_history:c3",
      JSON.stringify({
        id: "c3",
        timestamp: t0 + 5_000_000,
        appliedAt: null,
        prismVersion: "0.31.2",
        configVersion: 2,
        configHash: "c".repeat(64),
        source: "config-set",
        label: "pending",
        changes: [],
        snapshot: { SCAN_INTERVAL_MS: "30000" },
      }),
      t0 + 5_000_000,
    );
    insertMetadata.run(
      "config_history:c4",
      JSON.stringify({
        id: "c4",
        timestamp: t0 + 4_000_000,
        appliedAt: t0 + 4_200_000,
        prismVersion: "0.31.2",
        configVersion: 2,
        configHash: "d".repeat(64),
        source: "hot-reload",
        label: "hot reload",
        changes: [{ key: "SCAN_INTERVAL_MS", from: "60000", to: "30000" }],
        snapshot: { SCAN_INTERVAL_MS: "30000", MIN_POOL_TVL_USD: "10000" },
      }),
      t0 + 4_000_000,
    );
    insertMetadata.run("config_history:broken", "not json", t0);
    insertMetadata.run("unrelated:key", "ignored", t0);
    const insertPosition = db.prepare(
      `INSERT INTO positions (position_id, pool_address, timestamp, closed_at,
         paper_exited_at, realized_pnl_usd, cumulative_fees_claimed_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPosition.run("p1", "PoolA111", t0, t0 + 1_800_000, null, 2.5, 0.5);
    insertPosition.run("p2", "PoolA111", t0, t0 + 7_200_000, null, -1.25, 0.25);
    insertPosition.run("p3", "PoolB222", t0, null, t0 + 9_000_000, null, 0.1);
    insertPosition.run("p4", "PoolB222", t0, null, null, 5, 0);
    const insertAudit = db.prepare(
      `INSERT INTO audit (id, position_id, action, reasoning, timestamp, executed)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertAudit.run("a1", "p1", "EXIT", "[tp-target] take profit", t0 + 1_800_000, 1);
    insertAudit.run("a2", "p1", "EXIT", "[stop-loss] rejected", t0 + 1_700_000, 0);
    insertAudit.run("a3", "p2", "EXIT", "[ta-exhaustion] exhausted", t0 + 7_200_000, 1);
    insertAudit.run("a4", "p1", "ENTER", "[breakout] entry", t0, 1);
    insertAudit.run("a5", "p4", "EXIT", "[tp-target] not closed", t0 + 9_500_000, 1);
  } finally {
    db.close();
  }
  return path;
}

/** Run the Blood epoch-attribution-ledger subcommand and diff against the TS oracle. */
export function epochAttributionLedgerParityDiffs(bin: string, dbPath?: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-epoch-attribution-parity-"));
  try {
    const fixturePath = dbPath ?? writeEpochAttributionParityFixture(join(dir, "epoch.sqlite"));
    const out = join(dir, "rows.json");
    execFileSync(bin, ["epoch-attribution-ledger", fixturePath, out], {
      encoding: "utf8",
      timeout: 120_000,
      stdio: "pipe",
    });
    const docText = readFileSync(out, "utf8");
    return epochAttributionLedgerDiffs(docText, readEpochAttributionLedgerDoc(fixturePath));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Compare a Blood audit-replay-ledger document against the TS oracle document. */
export function auditReplayLedgerDiffs(docText: string, want: AuditReplayLedgerDoc): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = auditReplayLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the audit-replay-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalAuditReplayLedgerDocument(parsed.data);
  const wantText = canonicalAuditReplayLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood audit-replay-ledger subcommand over a database and diff it against the TS oracle. */
export function auditReplayLedgerParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-audit-replay-ledger-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["audit-replay-ledger", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  return auditReplayLedgerDiffs(docText, readAuditReplayLedgerDoc(dbPath));
}

/** Compare a Blood jupiter-v2-evidence document against the TS oracle document. */
export function jupiterV2EvidenceDiffs(docText: string, want: JupiterV2EvidenceDoc): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = jupiterV2EvidenceDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the jupiter-v2-evidence schema: ${parsed.error.message}`];
  }
  const gotText = canonicalJupiterV2EvidenceDocument(parsed.data);
  const wantText = canonicalJupiterV2EvidenceDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood jupiter-v2-evidence subcommand over a database and diff it against the TS oracle. */
export function jupiterV2EvidenceParityDiffs(bin: string, dbPath: string, key: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-jupiter-v2-evidence-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["jupiter-v2-evidence", dbPath, out, key], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  const want = readJupiterV2EvidenceDoc(dbPath, key);
  if (want === null) return [`ts oracle failed to read ${dbPath}`];
  return jupiterV2EvidenceDiffs(docText, want);
}

/** Compare a Blood calibration-holdout-ledger document against the TS oracle document. */
export function calibrationHoldoutLedgerDiffs(
  docText: string,
  want: CalibrationHoldoutLedgerDoc,
): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = calibrationHoldoutLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the calibration-holdout-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalCalibrationHoldoutLedgerDocument(parsed.data);
  const wantText = canonicalCalibrationHoldoutLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood calibration-holdout-ledger subcommand over a database and diff it against the TS oracle. */
export function calibrationHoldoutLedgerParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-calibration-holdout-ledger-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["calibration-holdout-ledger", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  return calibrationHoldoutLedgerDiffs(docText, readCalibrationHoldoutLedgerDoc(dbPath));
}

/** Compare a Blood promotion-readiness-ledger document against the TS oracle document. */
export function promotionReadinessLedgerDiffs(
  docText: string,
  want: PromotionReadinessLedgerDoc,
): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = promotionReadinessLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the promotion-readiness-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalPromotionReadinessLedgerDocument(parsed.data);
  const wantText = canonicalPromotionReadinessLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood promotion-readiness-ledger subcommand over a database and diff it against the TS oracle. */
export function promotionReadinessLedgerParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-promotion-readiness-ledger-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["promotion-readiness-ledger", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  return promotionReadinessLedgerDiffs(docText, readPromotionReadinessLedgerDoc(dbPath));
}

/** Compare a Blood tax-export-ledger document against the TS oracle document. */
export function taxExportLedgerDiffs(docText: string, want: TaxExportLedgerDoc): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = taxExportLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the tax-export-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalTaxExportLedgerDocument(parsed.data);
  const wantText = canonicalTaxExportLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood tax-export-ledger subcommand over a database and diff it against the TS oracle. */
export function taxExportLedgerParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-tax-export-ledger-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["tax-export-ledger", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  return taxExportLedgerDiffs(docText, readTaxExportLedgerDoc(dbPath));
}

/** Compare a Blood paper-drift-ledger document against the TS oracle document. */
export function paperDriftLedgerDiffs(docText: string, want: PaperDriftLedgerDoc): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = paperDriftLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the paper-drift-ledger schema: ${parsed.error.message}`];
  }
  const gotText = canonicalPaperDriftLedgerDocument(parsed.data);
  const wantText = canonicalPaperDriftLedgerDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood paper-drift-ledger subcommand over a database and diff it against the TS oracle. */
export function paperDriftLedgerParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-paper-drift-ledger-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["paper-drift-ledger", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  return paperDriftLedgerDiffs(docText, readPaperDriftLedgerDoc(dbPath));
}

/** Compare a Blood harness-ledger-snapshot document against the TS oracle document. */
export function harnessLedgerSnapshotDiffs(
  docText: string,
  want: HarnessLedgerSnapshotDoc,
): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = harnessLedgerSnapshotDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the harness-ledger-snapshot schema: ${parsed.error.message}`];
  }
  const gotText = canonicalHarnessLedgerSnapshotDocument(parsed.data);
  const wantText = canonicalHarnessLedgerSnapshotDocument(want);
  return gotText === wantText ? [] : [`blood ${gotText} ts ${wantText}`];
}

/** Run the Blood harness-ledger-snapshot subcommand over a database and diff it against the TS oracle. */
export function harnessLedgerSnapshotParityDiffs(bin: string, dbPath: string): Diff[] {
  const dir = mkdtempSync(join(tmpdir(), "blood-harness-ledger-snapshot-parity-"));
  const out = join(dir, "snapshot.json");
  execFileSync(bin, ["harness-ledger-snapshot", dbPath, out], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  const docText = readFileSync(out, "utf8");
  return harnessLedgerSnapshotDiffs(docText, readHarnessLedgerSnapshotDoc(dbPath));
}

/** Compare a Blood report-ledger document against the TS oracle document. */
export function reportLedgerDiffs(docText: string, want: ReportLedgerDoc): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = reportLedgerDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the report-ledger schema: ${parsed.error.message}`];
  }
  const got = canonicalReportLedgerDocument(parsed.data);
  const expected = canonicalReportLedgerDocument(want);
  return got === expected ? [] : [`report-ledger document differs: blood ${got.slice(0, 400)}`];
}

/** Compare a Blood report-snapshots document against the TS oracle document. */
export function reportSnapshotsDiffs(docText: string, want: ReportSnapshotsDoc): Diff[] {
  let json: unknown;
  try {
    json = JSON.parse(docText);
  } catch (error) {
    return [`blood output is not JSON: ${error instanceof Error ? error.message : String(error)}`];
  }
  const parsed = reportSnapshotsDocSchema.safeParse(json);
  if (!parsed.success) {
    return [`blood output failed the report-snapshots schema: ${parsed.error.message}`];
  }
  const got = canonicalReportSnapshotsDocument(parsed.data);
  const expected = canonicalReportSnapshotsDocument(want);
  return got === expected ? [] : [`report-snapshots document differs: blood ${got.slice(0, 400)}`];
}

function runReportLedgerBinary(
  bin: string,
  dbPath: string,
  extraArgs: ReadonlyArray<string>,
): string {
  const dir = mkdtempSync(join(tmpdir(), "blood-report-ledger-parity-"));
  const out = join(dir, "rows.json");
  execFileSync(bin, ["report-ledger", dbPath, out, ...extraArgs], {
    encoding: "utf8",
    timeout: 120_000,
    stdio: "pipe",
  });
  return readFileSync(out, "utf8");
}

/** Run the Blood report-ledger subcommand over a database and diff it against the TS oracle. */
export function reportLedgerParityDiffs(bin: string, dbPath: string): Diff[] {
  const docText = runReportLedgerBinary(bin, dbPath, ["wallet-1", "agent-1"]);
  return reportLedgerDiffs(docText, readReportLedgerDoc(dbPath, "wallet-1", "agent-1"));
}

/** Run the Blood report-ledger snapshot modes and diff them against the TS oracle. */
export function reportSnapshotsParityDiffs(
  bin: string,
  dbPath: string,
  pools: ReadonlyArray<string>,
  startMs: number,
  endMs: number,
): Diff[] {
  const windowText = runReportLedgerBinary(bin, dbPath, [
    "snapshots",
    String(startMs),
    String(endMs),
    ...pools,
  ]);
  const latestText = runReportLedgerBinary(bin, dbPath, ["latest", ...pools]);
  return [
    ...reportSnapshotsDiffs(windowText, readReportSnapshotsDoc(dbPath, pools, startMs, endMs)),
    ...reportSnapshotsDiffs(latestText, readReportLatestSnapshotsDoc(dbPath, pools)),
  ];
}

/** Which read-only ledger parity checks the gate should run. */
export interface LedgerParitySelection {
  readonly ledger: boolean;
  readonly ledgerAudit: boolean;
  readonly forensicsLedger: boolean;
  readonly auditReplayLedger: boolean;
  readonly paperDriftLedger: boolean;
  readonly harnessLedgerSnapshot: boolean;
  readonly reportLedger: boolean;
  readonly strategyScorecard: boolean;
  readonly venueScorecard: boolean;
  readonly venueScorecardDamm: boolean;
  readonly epochAttribution: boolean;
  readonly jupiterV2Evidence: boolean;
  readonly calibrationHoldoutLedger: boolean;
  readonly promotionReadinessLedger: boolean;
  readonly taxExportLedger: boolean;
}

/** One labelled ledger parity check result. */
export interface LedgerParityRun {
  readonly label: string;
  readonly diffs: Diff[];
}

/** Run the selected read-only ledger parity checks over one ledger fixture. */
export function ledgerParityRuns(
  bin: string,
  dbPath: string,
  selection: LedgerParitySelection,
): LedgerParityRun[] {
  const checks: ReadonlyArray<{
    readonly selected: boolean;
    readonly label: string;
    readonly run: () => Diff[];
  }> = [
    {
      selected: selection.ledger,
      label: "ledger-parity blood parity",
      run: () => ledgerParityPixtureDiffs(bin, dbPath),
    },
    {
      selected: selection.ledgerAudit,
      label: "ledger-audit blood parity",
      run: () => ledgerAuditParityDiffs(bin, dbPath),
    },
    {
      selected: selection.forensicsLedger,
      label: "forensics-ledger blood parity",
      run: () => forensicsLedgerParityDiffs(bin, dbPath),
    },
    {
      selected: selection.auditReplayLedger,
      label: "audit-replay-ledger blood parity",
      run: () => auditReplayLedgerParityDiffs(bin, dbPath),
    },
    {
      selected: selection.paperDriftLedger,
      label: "paper-drift-ledger blood parity",
      run: () => paperDriftLedgerParityDiffs(bin, dbPath),
    },
    {
      selected: selection.harnessLedgerSnapshot,
      label: "harness-ledger-snapshot blood parity",
      run: () => harnessLedgerSnapshotParityDiffs(bin, dbPath),
    },
    {
      selected: selection.reportLedger,
      label: "report-ledger blood parity",
      run: () => reportLedgerParityDiffs(bin, dbPath),
    },
    {
      selected: selection.reportLedger,
      label: "report-ledger snapshots blood parity",
      run: () =>
        reportSnapshotsParityDiffs(bin, dbPath, ["pool-a", "pool-b", "pool-e"], 0, 9999999999999),
    },
    {
      selected: selection.strategyScorecard,
      label: "strategy-scorecard-ledger parity",
      run: () => strategyScorecardLedgerParityDiffs(bin, dbPath),
    },
    {
      selected: selection.venueScorecard,
      label: "venue-scorecard-ledger parity",
      run: () => venueScorecardLedgerParityDiffs(bin, dbPath),
    },
    {
      selected: selection.venueScorecardDamm,
      label: "venue-scorecard-damm-ledger parity",
      run: () => venueScorecardDammLedgerParityDiffs(bin),
    },
    {
      selected: selection.epochAttribution,
      label: "epoch-attribution-ledger parity",
      run: () => epochAttributionLedgerParityDiffs(bin),
    },
    {
      selected: selection.jupiterV2Evidence,
      label: "jupiter-v2-evidence blood parity",
      run: () =>
        jupiterV2EvidenceParityDiffs(bin, dbPath, JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD),
    },
    {
      selected: selection.calibrationHoldoutLedger,
      label: "calibration-holdout-ledger blood parity",
      run: () => calibrationHoldoutLedgerParityDiffs(bin, dbPath),
    },
    {
      selected: selection.promotionReadinessLedger,
      label: "promotion-readiness-ledger blood parity",
      run: () => promotionReadinessLedgerParityDiffs(bin, dbPath),
    },
    {
      selected: selection.taxExportLedger,
      label: "tax-export-ledger blood parity",
      run: () => taxExportLedgerParityDiffs(bin, dbPath),
    },
  ];
  return checks
    .filter((check) => check.selected)
    .map((check) => ({
      label: check.label,
      diffs: check.run(),
    }));
}
