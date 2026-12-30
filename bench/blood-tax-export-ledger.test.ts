/**
 * `prism export --tax` ledger read: the Blood `tax-export-ledger` subcommand
 * (read-only `bsqlite`) is the primary path behind the tax export; the
 * TypeScript `bun:sqlite` reader is the fallback on kernel outage and the
 * parity oracle.
 *
 * Both paths must produce byte-identical export JSON / CSV artifacts over the
 * fixture, over a precision probe ledger and over an older schema variant.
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
import { buildTaxExport, renderTaxExport, type TaxExportOptions } from "../engine/tax-export.js";
import { loadTaxExportLedger } from "../engine/tax-export-ledger.js";
import { LEDGER_FIXTURE_REL, taxExportLedgerParityDiffs } from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

function exportJson(
  dbPath: string,
  options: TaxExportOptions,
  deps: { readonly binary?: string | null },
): string {
  const ledger = loadTaxExportLedger(dbPath, deps);
  return JSON.stringify(buildTaxExport(ledger, options));
}

function exportCsv(
  dbPath: string,
  options: TaxExportOptions,
  deps: { readonly binary?: string | null },
): string {
  const ledger = loadTaxExportLedger(dbPath, deps);
  return renderTaxExport(buildTaxExport(ledger, options)).payload;
}

function seededDb() {
  const dir = mkdtempSync(join(tmpdir(), "blood-tax-export-ledger-"));
  const dbPath = join(dir, "ledger.sqlite");
  copyFileSync(FIXTURE, dbPath);
  const db = new Database(dbPath);
  try {
    // A double whose shortest round-trip text needs 17 significant digits.
    db.query("UPDATE positions SET realized_pnl_usd = ? WHERE position_id = 'pos-2'").run(
      0.10000000000000002,
    );
    db.query(
      `INSERT INTO fee_claims (
         id, pool_address, position_pubkey, net_fees_usd, sol_price_usd,
         tx_signature, fee_transfer_tx_signature, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "claim-1",
      "pool-a",
      "pub-1",
      0.10000000000000002,
      150.25,
      "tx-1",
      null,
      1_700_000_500_000,
    );
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

function legacySchemaDb() {
  const dir = mkdtempSync(join(tmpdir(), "blood-tax-export-legacy-"));
  const dbPath = join(dir, "legacy.sqlite");
  const db = new Database(dbPath);
  try {
    db.exec(`CREATE TABLE positions (
      pool_address TEXT NOT NULL,
      deposited_usd REAL,
      timestamp INTEGER,
      closed_at INTEGER,
      realized_pnl_usd REAL
    )`);
    db.query(
      "INSERT INTO positions (pool_address, deposited_usd, timestamp, closed_at, realized_pnl_usd) VALUES (?, ?, ?, ?, ?)",
    ).run("pool-legacy", 25.5, 1_700_000_000_000, 1_700_000_100_000, 1.25);
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

describe("tax-export ledger read (TS fallback)", () => {
  it("reads the fixture ledger when the Blood binary is unavailable", () => {
    const ledger = loadTaxExportLedger(FIXTURE, { binary: null });
    expect(ledger.positions.length).toBeGreaterThan(0);
    expect(ledger.events.length).toBeGreaterThan(0);
  });

  it("falls back when the Blood binary fails or emits garbage", () => {
    const { dir, dbPath } = seededDb();
    const binDir = mkdtempSync(join(tmpdir(), "blood-tax-export-ledger-broken-"));
    try {
      const broken = join(binDir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const garbage = join(binDir, "garbage-kernel");
      writeFileSync(garbage, '#!/bin/sh\nprintf "not-json" > "$3"\n');
      chmodSync(garbage, 0o755);
      for (const options of [{ mode: "all" }, { mode: "live" }, { mode: "paper" }] as const) {
        const fallback = exportJson(dbPath, options, { binary: null });
        expect(exportJson(dbPath, options, { binary: broken })).toBe(fallback);
        expect(exportJson(dbPath, options, { binary: garbage })).toBe(fallback);
      }
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(bloodBinary === null)("tax-export ledger read (Blood primary)", () => {
  it("emits byte-identical export JSON and CSV to the TypeScript read and leaves the ledger untouched", () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = seededDb();
    try {
      const optionsList: TaxExportOptions[] = [
        { mode: "all", format: "json" },
        { mode: "live", format: "csv" },
        { mode: "paper", method: "hifo", format: "json" },
      ];
      for (const path of [FIXTURE, dbPath]) {
        const before = readFileSync(path);
        for (const options of optionsList) {
          expect(exportJson(path, options, { binary: bloodBinary })).toBe(
            exportJson(path, options, { binary: null }),
          );
          expect(exportCsv(path, options, { binary: bloodBinary })).toBe(
            exportCsv(path, options, { binary: null }),
          );
        }
        expect(readFileSync(path).equals(before)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves full double precision through the numeric transport", () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = seededDb();
    try {
      const ledger = loadTaxExportLedger(dbPath, { binary: bloodBinary });
      expect(ledger.positions.find((p) => p.positionId === "pos-2")?.realizedPnlUsd).toBe(
        0.10000000000000002,
      );
      expect(ledger.feeClaims[0]?.netFeesUsd).toBe(0.10000000000000002);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads older schema variants identically to the TypeScript read", () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = legacySchemaDb();
    try {
      for (const options of [{ mode: "all", format: "json" }] as const) {
        expect(exportJson(dbPath, options, { binary: bloodBinary })).toBe(
          exportJson(dbPath, options, { binary: null }),
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits the same tax-export-ledger document as the TS oracle", () => {
    if (bloodBinary === null) return;
    expect(taxExportLedgerParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
    const seeded = seededDb();
    try {
      expect(taxExportLedgerParityDiffs(bloodBinary, seeded.dbPath)).toEqual([]);
    } finally {
      rmSync(seeded.dir, { recursive: true, force: true });
    }
    const legacy = legacySchemaDb();
    try {
      expect(taxExportLedgerParityDiffs(bloodBinary, legacy.dbPath)).toEqual([]);
    } finally {
      rmSync(legacy.dir, { recursive: true, force: true });
    }
  });
});
