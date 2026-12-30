// Read-only SQLite ledger parity prototype: Blood `ledger-parity` agrees with
// the TypeScript oracle over the committed synthetic fixture. Skips (like the
// other Blood tests) when no kernel binary is available.
import { existsSync } from "node:fs";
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
