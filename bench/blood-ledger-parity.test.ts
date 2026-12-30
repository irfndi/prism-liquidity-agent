// Read-only SQLite ledger parity prototype: Blood `ledger-parity` agrees with
// the TypeScript oracle over the committed synthetic fixture. Skips (like the
// other Blood tests) when no kernel binary is available.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LEDGER_FIXTURE_REL, ledgerParityPixtureDiffs } from "../scripts/blood/parity-ledger.js";
import { readLedgerParity } from "../scripts/blood/oracle-ledger-parity.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
// Resolve the local parity build directly: the shared kernel resolver honors
// PRISM_BLOOD_BIN, which the test setup points at the TA-enter TS shim.
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const binPath = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;
const available = binPath !== null && existsSync(FIXTURE);

describe.skipIf(!available)("Blood read-only ledger parity", () => {
  it("emits byte-identical aggregates to the TS ledger queries", () => {
    if (binPath === null) return;
    const diffs = ledgerParityPixtureDiffs(binPath, FIXTURE);
    expect(diffs).toEqual([]);
  });

  it("rejects an output path that aliases the input database", () => {
    if (binPath === null) return;
    const dir = mkdtempSync(join(tmpdir(), "blood-ledger-alias-"));
    const input = join(dir, "ledger.sqlite");
    copyFileSync(FIXTURE, input);
    const original = readFileSync(input);
    const hardLink = join(dir, "hard-link.sqlite");
    linkSync(input, hardLink);
    const symlinkToHardLink = join(dir, "out.json");
    symlinkSync(hardLink, symlinkToHardLink);
    for (const out of [input, hardLink, symlinkToHardLink]) {
      const result = spawnSync(binPath, ["ledger-parity", input, out], { encoding: "utf8" });
      expect(result.status).toBe(2);
      expect(readFileSync(input).equals(original)).toBe(true);
    }
  });

  it("reads the expected closed-position and drift aggregates from the fixture", () => {
    const doc = readLedgerParity(FIXTURE);
    expect(doc.closed_realized.closed_positions).toBe(6);
    expect(doc.closed_realized.priced_usd_positions).toBe(4);
    expect(doc.closed_realized.realized_pnl_usd_micro).toBe(10_250_000);
    expect(doc.event_audit_drift.missing_exit_event).toBe(1);
    expect(doc.event_audit_drift.missing_exit_audit).toBe(1);
    expect(doc.fee_conversion.due_count).toBe(3);
  });
});
