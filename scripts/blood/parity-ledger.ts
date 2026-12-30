// Parity family: read-only SQLite ledger prototype (`native/blood/ledger_parity.blood`).
//
// The Blood binary opens the committed synthetic ledger fixture read-only with
// bsqlite and emits the aggregate JSON document; the TS oracle runs the same
// four queries through bun:sqlite. Both documents are canonicalized (sorted keys,
// no whitespace) and compared section by section. The reported mismatch count is
// the number of differing document sections.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Diff } from "./parity-types.js";
import {
  canonicalLedgerSections,
  ledgerParityDocSchema,
  readLedgerParity,
  type LedgerParityDoc,
} from "./oracle-ledger-parity.js";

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
