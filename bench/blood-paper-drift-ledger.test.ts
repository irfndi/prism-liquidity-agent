/**
 * `prism forensics --paper-drift` / MCP `prism_paper_drift` ledger read: the
 * Blood `paper-drift-ledger` subcommand (read-only `bsqlite`) is the primary
 * path behind the drift report; the TypeScript ledger read is the fallback on
 * kernel outage and the parity oracle.
 *
 * Both paths must produce byte-identical drift JSON over the committed
 * synthetic ledger fixture.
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
  readPaperDriftLedgerKernel,
  type PaperDriftLedgerKernelDeps,
} from "../engine/blood-paper-drift-ledger-kernel.js";
import { readPaperDriftReport, type PaperDriftReadOptions } from "../engine/paper-drift.js";
import { LEDGER_FIXTURE_REL, paperDriftLedgerParityDiffs } from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
// Resolve the local parity build directly: the shared kernel resolver honors
// PRISM_BLOOD_BIN, which the test setup points at the TA-enter TS shim.
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

const ALL: PaperDriftReadOptions = {
  paperDbPath: FIXTURE,
  liveDbPath: FIXTURE,
  all: true,
  now: 1_700_086_650_000,
};
const WINDOWED: PaperDriftReadOptions = {
  paperDbPath: FIXTURE,
  liveDbPath: FIXTURE,
  windowDays: 1,
  now: 1_700_086_650_000,
};

function payload(options: PaperDriftReadOptions, kernelDeps: PaperDriftLedgerKernelDeps): string {
  return JSON.stringify(readPaperDriftReport({ ...options, kernelDeps }));
}

function makeMinimalPreMigrationDb(dir: string): string {
  const dbPath = join(dir, "minimal.sqlite");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE positions (
      position_id TEXT PRIMARY KEY,
      pool_address TEXT NOT NULL,
      position_pubkey TEXT,
      deposited_usd REAL,
      closed_at INTEGER,
      realized_pnl_usd REAL
    );
  `);
  db.close();
  return dbPath;
}

describe("paper-drift ledger read (TS fallback)", () => {
  it("reads both profile DBs when the Blood binary is unavailable", () => {
    // SAFETY: the payload is the test's own JSON.stringify of the report.
    const parsed = JSON.parse(payload(ALL, { binary: null })) as {
      overall: { paper: { closes: number }; live: { closes: number } };
    };
    expect(parsed.overall.paper.closes).toBeGreaterThan(0);
    expect(parsed.overall.live.closes).toBeGreaterThan(0);
  });

  it("falls back when the Blood binary fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-paper-drift-ledger-broken-"));
    try {
      const broken = join(dir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      expect(payload(ALL, { binary: broken })).toBe(payload(ALL, { binary: null }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back when the Blood document is malformed", () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-paper-drift-ledger-garbage-"));
    try {
      const garbage = join(dir, "garbage-kernel");
      writeFileSync(garbage, '#!/bin/sh\nprintf "not-json" > "$3"\n');
      chmodSync(garbage, 0o755);
      expect(payload(ALL, { binary: garbage })).toBe(payload(ALL, { binary: null }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back on a pre-migration schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-paper-drift-ledger-old-"));
    try {
      const dbPath = makeMinimalPreMigrationDb(dir);
      const report = readPaperDriftReport({
        paperDbPath: dbPath,
        liveDbPath: dbPath,
        all: true,
        kernelDeps: { binary: null },
      });
      expect(report.overall.paper.closes).toBe(0);
      expect(report.overall.live.closes).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(bloodBinary === null)("paper-drift ledger read (Blood primary)", () => {
  it("reads the profile ledger rows through the runtime kernel", () => {
    if (bloodBinary === null) return;
    const rows = readPaperDriftLedgerKernel(FIXTURE, { binary: bloodBinary });
    expect(rows).not.toBeNull();
    expect(rows?.positions.map((row) => row.position_id)).toEqual([
      "pos-1",
      "pos-2",
      "pos-3",
      "pos-4",
      "pos-6",
      "pos-7",
    ]);
    expect(rows?.positions.find((row) => row.position_id === "pos-1")?.realized_pnl_usd).toBe(12.5);
    expect(rows?.enterDecisions).toEqual([
      { pool_address: "pool-a", timestamp: 1_699_999_000_000, executed: 1 },
    ]);
    expect(rows?.eventCosts.length).toBeGreaterThan(0);
    expect(rows?.settlementJobs.length).toBeGreaterThan(0);
    expect(rows?.dlmmProPositions).toEqual([]);
  });

  it("reads byte-identical drift JSON to the TypeScript read", () => {
    if (bloodBinary === null) return;
    const before = readFileSync(FIXTURE);
    for (const options of [ALL, WINDOWED]) {
      expect(payload(options, { binary: bloodBinary })).toBe(payload(options, { binary: null }));
    }
    expect(readFileSync(FIXTURE).equals(before)).toBe(true);
  });

  it("preserves full double precision through the numeric transport", () => {
    if (bloodBinary === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-paper-drift-ledger-precision-"));
    try {
      const dbPath = join(dir, "ledger.sqlite");
      copyFileSync(FIXTURE, dbPath);
      const db = new Database(dbPath);
      try {
        // A double whose shortest round-trip text needs 17 significant digits.
        db.query("UPDATE positions SET realized_pnl_usd = ? WHERE position_id = 'pos-2'").run(
          0.10000000000000002,
        );
        db.query(
          "UPDATE settlement_jobs SET execution_cost_usd = ? WHERE position_id = 'pos-1'",
        ).run(0.30000000000000004);
      } finally {
        db.close();
      }
      const rows = readPaperDriftLedgerKernel(dbPath, { binary: bloodBinary });
      expect(rows?.positions.find((row) => row.position_id === "pos-2")?.realized_pnl_usd).toBe(
        0.10000000000000002,
      );
      expect(
        rows?.settlementJobs.find((row) => row.position_id === "pos-1")?.execution_cost_usd,
      ).toBe(0.30000000000000004);
      const options: PaperDriftReadOptions = {
        paperDbPath: dbPath,
        liveDbPath: dbPath,
        all: true,
        now: 1_700_086_650_000,
      };
      expect(payload(options, { binary: bloodBinary })).toBe(payload(options, { binary: null }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null for a pre-migration schema so the caller falls back", () => {
    if (bloodBinary === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-paper-drift-ledger-old-kernel-"));
    try {
      const dbPath = makeMinimalPreMigrationDb(dir);
      expect(readPaperDriftLedgerKernel(dbPath, { binary: bloodBinary })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits the same paper-drift-ledger document as the TS oracle", () => {
    if (bloodBinary === null) return;
    expect(paperDriftLedgerParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
  });
});
