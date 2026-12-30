/**
 * Promotion readiness read-only loader: the Blood `promotion-readiness-ledger`
 * subcommand (read-only `bsqlite`) is primary for the schema probes and closed
 * position metadata, and the existing `ledger-audit` Blood kernel is primary
 * for the closed-position audit rows. The TypeScript reads stay the fallback on
 * kernel outage and the parity oracle.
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
import { loadPromotionReadinessInput } from "../engine/promotion-readiness.js";
import {
  LEDGER_FIXTURE_REL,
  promotionReadinessLedgerParityDiffs,
} from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;
const VERSION = "0.23.2";

function inputJson(dbPath: string, deps: { readonly binary?: string | null }): string {
  return JSON.stringify(loadPromotionReadinessInput(dbPath, VERSION, deps));
}

function seededDb() {
  const dir = mkdtempSync(join(tmpdir(), "blood-promotion-readiness-"));
  const dbPath = join(dir, "ledger.sqlite");
  copyFileSync(FIXTURE, dbPath);
  const db = new Database(dbPath);
  try {
    db.query("UPDATE positions SET realized_pnl_usd = ? WHERE position_id = 'pos-2'").run(
      0.10000000000000002,
    );
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

describe("promotion-readiness ledger read (TS fallback)", () => {
  it("reads the fixture ledger when the Blood binary is unavailable", () => {
    const input = loadPromotionReadinessInput(FIXTURE, VERSION, { binary: null });
    expect(input.sourceReadable).toBe(true);
    expect(input.schema.integrityOk).toBe(true);
    expect(input.schema.schemaVersion).toBe(65);
    expect(input.positions.length).toBeGreaterThan(0);
  });

  it("reports missing tables without the kernel", () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-promotion-readiness-missing-"));
    try {
      const dbPath = join(dir, "partial.sqlite");
      const db = new Database(dbPath);
      try {
        db.exec("CREATE TABLE positions (position_id TEXT, closed_at INTEGER)");
      } finally {
        db.close();
      }
      const input = loadPromotionReadinessInput(dbPath, VERSION, { binary: null });
      expect(input.sourceReadable).toBe(false);
      expect(input.schema.missingTables).toEqual(["_migrations", "position_events"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back when the Blood binary fails or emits garbage", () => {
    const { dir, dbPath } = seededDb();
    const binDir = mkdtempSync(join(tmpdir(), "blood-promotion-readiness-broken-"));
    try {
      const broken = join(binDir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const garbage = join(binDir, "garbage-kernel");
      writeFileSync(garbage, '#!/bin/sh\nprintf "not-json" > "$3"\n');
      chmodSync(garbage, 0o755);
      const fallback = inputJson(dbPath, { binary: null });
      expect(inputJson(dbPath, { binary: broken })).toBe(fallback);
      expect(inputJson(dbPath, { binary: garbage })).toBe(fallback);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(bloodBinary === null)("promotion-readiness ledger read (Blood primary)", () => {
  it("emits byte-identical readiness JSON to the TypeScript read and leaves the ledger untouched", () => {
    if (bloodBinary === null) return;
    const { dir, dbPath } = seededDb();
    try {
      for (const path of [FIXTURE, dbPath]) {
        const before = readFileSync(path);
        expect(inputJson(path, { binary: bloodBinary })).toBe(inputJson(path, { binary: null }));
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
      const input = loadPromotionReadinessInput(dbPath, VERSION, { binary: bloodBinary });
      expect(input.positions.find((p) => p.positionId === "pos-2")?.realizedPnlUsd).toBe(
        0.10000000000000002,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits the same promotion-readiness-ledger document as the TS oracle", () => {
    if (bloodBinary === null) return;
    expect(promotionReadinessLedgerParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
    const { dir, dbPath } = seededDb();
    try {
      expect(promotionReadinessLedgerParityDiffs(bloodBinary, dbPath)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
