// TypeScript oracle for the Blood read-only `jupiter-v2-evidence` subcommand
// (`native/blood/jupiter_v2_evidence.blood`): the metadata read behind the
// Jupiter Swap V2 shadow evidence report.
//
// Blood opens the database reader-only through `bsqlite` and runs the exact
// query below; this oracle runs the same SQL through `bun:sqlite` over the same
// database. Both documents are compared as canonical JSON (sorted keys).
import { Database } from "bun:sqlite";
import { z } from "zod";

export const JUPITER_V2_EVIDENCE_SQL =
  "SELECT CAST(value AS TEXT) AS value FROM metadata WHERE key = ?";

export const jupiterV2EvidenceDocSchema = z.object({
  value: z.string().nullable(),
});

export type JupiterV2EvidenceDoc = z.infer<typeof jupiterV2EvidenceDocSchema>;

export function readJupiterV2EvidenceDoc(dbPath: string, key: string): JupiterV2EvidenceDoc | null {
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const rows = z
        .array(jupiterV2EvidenceDocSchema)
        .parse(db.query(JUPITER_V2_EVIDENCE_SQL).all(key));
      return { value: rows[0]?.value ?? null };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Canonical JSON text (sorted object keys, no whitespace) for byte comparison. */
export function canonicalJupiterV2EvidenceDocument(doc: JupiterV2EvidenceDoc): string {
  return JSON.stringify({ value: doc.value });
}
