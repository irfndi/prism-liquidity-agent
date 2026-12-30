/**
 * `prism audit-pnl` ledger read: the Blood `ledger-audit` subcommand (read-only
 * `bsqlite`) is the primary path; the TypeScript query is the fallback on
 * kernel outage and the parity oracle.
 *
 * Both paths must produce the same closed-position rows and the same audit
 * output (byte-identical JSON payload) over the committed synthetic ledger
 * fixture.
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
import { readLedgerAuditRowsKernel } from "../engine/blood-ledger-audit-kernel.js";
import {
  auditRows,
  overheadNullRate,
  readClosedPositions,
  readClosedPositionsPrimary,
  type AuditRow,
} from "../engine/pnl-audit.js";
import { LEDGER_FIXTURE_REL, ledgerAuditParityDiffs } from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
// Resolve the local parity build directly: the shared kernel resolver honors
// PRISM_BLOOD_BIN, which the test setup points at the TA-enter TS shim.
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

function txRows(dbPath: string): AuditRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return readClosedPositions(db);
  } finally {
    db.close();
  }
}

function primaryRows(dbPath: string, binary: string | null): AuditRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return readClosedPositionsPrimary(db, dbPath, { binary });
  } finally {
    db.close();
  }
}

function auditPayload(rows: AuditRow[]): string {
  const audit = auditRows(rows);
  const rate = overheadNullRate(rows, { sinceMs: 0 });
  return JSON.stringify({ ...audit, applied: 0, overheadNullRate: rate });
}

describe("audit-pnl ledger read (TS fallback)", () => {
  it("falls back to the TS query when the Blood binary is unavailable", () => {
    const primary = primaryRows(FIXTURE, null);
    expect(primary).toEqual(txRows(FIXTURE));
    expect(auditPayload(primary)).toBe(auditPayload(txRows(FIXTURE)));
  });

  it("falls back to the TS query when the Blood binary fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-ledger-audit-broken-"));
    try {
      const broken = join(dir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const primary = primaryRows(FIXTURE, broken);
      expect(primary).toEqual(txRows(FIXTURE));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the TS query when the Blood document is malformed", () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-ledger-audit-garbage-"));
    try {
      const garbage = join(dir, "garbage-kernel");
      writeFileSync(garbage, '#!/bin/sh\nprintf "not-json" > "$3"\n');
      chmodSync(garbage, 0o755);
      const primary = primaryRows(FIXTURE, garbage);
      expect(primary).toEqual(txRows(FIXTURE));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the closed positions from the fixture, excluding unclosed rows", () => {
    const rows = txRows(FIXTURE);
    expect(rows.map((row) => row.positionId)).toEqual([
      "pos-1",
      "pos-2",
      "pos-4",
      "pos-6",
      "pos-7",
    ]);
    expect(rows[0]?.withdrawnUsd).toBe(115);
    expect(rows[0]?.sweepFeeUsd).toBe(1.25);
    expect(rows[0]?.entryFillVerified).toBe(true);
  });
});

describe.skipIf(bloodBinary === null)("audit-pnl ledger read (Blood primary)", () => {
  it("reads byte-identical rows and audit output to the TS query", () => {
    if (bloodBinary === null) return;
    const before = readFileSync(FIXTURE);
    const blood = primaryRows(FIXTURE, bloodBinary);
    expect(blood).toEqual(txRows(FIXTURE));
    expect(auditPayload(blood)).toBe(auditPayload(txRows(FIXTURE)));
    expect(readFileSync(FIXTURE).equals(before)).toBe(true);
  });

  it("emits the same ledger-audit document as the TS oracle", () => {
    if (bloodBinary === null) return;
    expect(ledgerAuditParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
  });

  it("preserves full double precision through the numeric transport", () => {
    if (bloodBinary === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-ledger-audit-precision-"));
    try {
      const dbPath = join(dir, "ledger.sqlite");
      copyFileSync(FIXTURE, dbPath);
      const db = new Database(dbPath);
      try {
        // A double whose shortest round-trip text needs 17 significant digits.
        db.query("UPDATE positions SET deposited_usd = ? WHERE position_id = 'pos-2'").run(
          0.10000000000000002,
        );
      } finally {
        db.close();
      }
      const rows = readLedgerAuditRowsKernel(dbPath, { binary: bloodBinary });
      expect(rows?.find((row) => row.position_id === "pos-2")?.deposited_usd).toBe(
        0.10000000000000002,
      );
      const blood = primaryRows(dbPath, bloodBinary);
      expect(blood).toEqual(txRows(dbPath));
      expect(auditPayload(blood)).toBe(auditPayload(txRows(dbPath)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
