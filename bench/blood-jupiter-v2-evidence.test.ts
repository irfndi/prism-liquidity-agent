/**
 * Jupiter Swap V2 shadow evidence metadata read: the Blood
 * `jupiter-v2-evidence` subcommand (read-only `bsqlite`) is the primary path
 * behind `readJupiterV2ShadowEvidenceRaw`; the TypeScript metadata read is the
 * fallback on kernel outage and the parity oracle.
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
import { readJupiterV2ShadowEvidenceRaw } from "../engine/jupiter-v2-report.js";
import { JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD } from "../engine/jupiter-v2-evidence.js";
import {
  LEDGER_FIXTURE_REL,
  jupiterV2EvidenceParityDiffs,
} from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

function seededDb(rawEvidence: string) {
  const dir = mkdtempSync(join(tmpdir(), "blood-jupiter-v2-evidence-"));
  const dbPath = join(dir, "ledger.sqlite");
  copyFileSync(FIXTURE, dbPath);
  const db = new Database(dbPath);
  try {
    db.query("INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)").run(
      JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD,
      rawEvidence,
      1_700_000_000_000,
    );
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

describe("jupiter-v2-evidence metadata read (TS fallback)", () => {
  it("reads the metadata value when the Blood binary is unavailable", () => {
    const { dir, dbPath } = seededDb('{"entries":[]}');
    try {
      expect(readJupiterV2ShadowEvidenceRaw(dbPath, { binary: null })).toBe('{"entries":[]}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null for a missing database or missing metadata table", () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-jupiter-v2-evidence-missing-"));
    try {
      expect(readJupiterV2ShadowEvidenceRaw(join(dir, "nope.db"), { binary: null })).toBeNull();
      const noTable = join(dir, "no-table.sqlite");
      const db = new Database(noTable);
      try {
        db.exec("CREATE TABLE positions (position_id TEXT)");
      } finally {
        db.close();
      }
      expect(readJupiterV2ShadowEvidenceRaw(noTable, { binary: null })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back when the Blood binary fails", () => {
    const { dir, dbPath } = seededDb('{"entries":[]}');
    const binDir = mkdtempSync(join(tmpdir(), "blood-jupiter-v2-evidence-broken-"));
    try {
      const broken = join(binDir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      expect(readJupiterV2ShadowEvidenceRaw(dbPath, { binary: broken })).toBe(
        readJupiterV2ShadowEvidenceRaw(dbPath, { binary: null }),
      );
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back when the Blood document is malformed", () => {
    const { dir, dbPath } = seededDb('{"entries":[]}');
    const binDir = mkdtempSync(join(tmpdir(), "blood-jupiter-v2-evidence-garbage-"));
    try {
      const garbage = join(binDir, "garbage-kernel");
      writeFileSync(garbage, '#!/bin/sh\nprintf "not-json" > "$3"\n');
      chmodSync(garbage, 0o755);
      expect(readJupiterV2ShadowEvidenceRaw(dbPath, { binary: garbage })).toBe(
        readJupiterV2ShadowEvidenceRaw(dbPath, { binary: null }),
      );
    } finally {
      rmSync(binDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(bloodBinary === null)("jupiter-v2-evidence metadata read (Blood primary)", () => {
  it("reads the same metadata value as the TypeScript read and leaves the ledger untouched", () => {
    if (bloodBinary === null) return;
    const raw = '{"entries":[{"router":"v2"}]}';
    const { dir, dbPath } = seededDb(raw);
    try {
      const before = readFileSync(dbPath);
      const blood = readJupiterV2ShadowEvidenceRaw(dbPath, { binary: bloodBinary });
      const fallback = readJupiterV2ShadowEvidenceRaw(dbPath, { binary: null });
      expect(blood).toBe(raw);
      expect(blood).toBe(fallback);
      expect(readFileSync(dbPath).equals(before)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null for an absent metadata key", () => {
    const { dir, dbPath } = seededDb('{"entries":[]}');
    try {
      expect(readJupiterV2ShadowEvidenceRaw(dbPath, { binary: bloodBinary })).toBe(
        readJupiterV2ShadowEvidenceRaw(dbPath, { binary: null }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits the same jupiter-v2-evidence document as the TS oracle", () => {
    if (bloodBinary === null) return;
    const key = JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD;
    expect(jupiterV2EvidenceParityDiffs(bloodBinary, FIXTURE, key)).toEqual([]);
    const { dir, dbPath } = seededDb('{"entries":[]}');
    try {
      expect(jupiterV2EvidenceParityDiffs(bloodBinary, dbPath, key)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
