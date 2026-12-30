/**
 * `prism forensics` ledger read: the Blood `forensics-ledger` subcommand
 * (read-only `bsqlite`) is the primary path behind the attribution, hold-bucket
 * and market-stage reports; the TypeScript ledger read is the fallback on
 * kernel outage and the parity oracle.
 *
 * Both paths must produce byte-identical report JSON over the committed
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
  readForensicsReport,
  readHoldBucketReport,
  readMarketStageAttributionReport,
} from "../cli/forensics.js";
import {
  readForensicsLedgerRowsKernel,
  type ForensicsLedgerKernelDeps,
} from "../engine/blood-forensics-ledger-kernel.js";
import { LEDGER_FIXTURE_REL, forensicsLedgerParityDiffs } from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
// Resolve the local parity build directly: the shared kernel resolver honors
// PRISM_BLOOD_BIN, which the test setup points at the TA-enter TS shim.
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

const ALL = { all: true, now: 1_700_001_000_000 } as const;
const WINDOWED = { windowDays: 1, now: 1_700_001_000_000 } as const;

async function reportPayload(
  dbPath: string,
  options: { all?: boolean; windowDays?: number; now?: number },
  deps: ForensicsLedgerKernelDeps,
): Promise<string> {
  const report = await readForensicsReport(dbPath, options, deps);
  const holdBuckets = await readHoldBucketReport(dbPath, options, deps);
  const marketStage = readMarketStageAttributionReport(dbPath, options, deps);
  return JSON.stringify({ report, holdBuckets, marketStage });
}

describe("forensics ledger read (TS fallback)", () => {
  it("reads the ledger when the Blood binary is unavailable", async () => {
    // SAFETY: the payload is the test's own JSON.stringify of the report objects.
    const payload = JSON.parse(await reportPayload(FIXTURE, ALL, { binary: null })) as {
      holdBuckets: { rows: unknown[] };
      marketStage: { rows: Array<{ marketStage: string }> };
    };
    expect(payload.holdBuckets.rows.length).toBeGreaterThan(0);
    expect(payload.marketStage.rows.map((row) => row.marketStage)).toEqual(
      expect.arrayContaining(["growth", "reversal"]),
    );
  });

  it("falls back when the Blood binary fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-forensics-ledger-broken-"));
    try {
      const broken = join(dir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const primary = await reportPayload(FIXTURE, ALL, { binary: broken });
      const fallback = await reportPayload(FIXTURE, ALL, { binary: null });
      expect(primary).toBe(fallback);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back when the Blood document is malformed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-forensics-ledger-garbage-"));
    try {
      const garbage = join(dir, "garbage-kernel");
      writeFileSync(garbage, '#!/bin/sh\nprintf "not-json" > "$3"\n');
      chmodSync(garbage, 0o755);
      const primary = await reportPayload(FIXTURE, ALL, { binary: garbage });
      const fallback = await reportPayload(FIXTURE, ALL, { binary: null });
      expect(primary).toBe(fallback);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(bloodBinary === null)("forensics ledger read (Blood primary)", () => {
  it("reads byte-identical reports to the TypeScript read", async () => {
    if (bloodBinary === null) return;
    const before = readFileSync(FIXTURE);
    for (const options of [ALL, WINDOWED]) {
      const blood = await reportPayload(FIXTURE, options, { binary: bloodBinary });
      const fallback = await reportPayload(FIXTURE, options, { binary: null });
      expect(blood).toBe(fallback);
    }
    expect(readFileSync(FIXTURE).equals(before)).toBe(true);
  });

  it("emits the same forensics-ledger document as the TS oracle", () => {
    if (bloodBinary === null) return;
    expect(forensicsLedgerParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
  });

  it("preserves full double precision through the numeric transport", async () => {
    if (bloodBinary === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-forensics-ledger-precision-"));
    try {
      const dbPath = join(dir, "ledger.sqlite");
      copyFileSync(FIXTURE, dbPath);
      const db = new Database(dbPath);
      try {
        // A double whose shortest round-trip text needs 17 significant digits.
        db.query("UPDATE positions SET realized_pnl_usd = ? WHERE position_id = 'pos-2'").run(
          0.10000000000000002,
        );
      } finally {
        db.close();
      }
      const rows = readForensicsLedgerRowsKernel(dbPath, { binary: bloodBinary });
      expect(rows?.positions.find((row) => row.position_id === "pos-2")?.realized_pnl_usd).toBe(
        0.10000000000000002,
      );
      const blood = await reportPayload(dbPath, ALL, { binary: bloodBinary });
      const fallback = await reportPayload(dbPath, ALL, { binary: null });
      expect(blood).toBe(fallback);
      expect(forensicsLedgerParityDiffs(bloodBinary, dbPath)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
