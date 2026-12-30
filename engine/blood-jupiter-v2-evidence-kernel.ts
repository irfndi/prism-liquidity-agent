/**
 * Client for the Blood read-only `jupiter-v2-evidence` subcommand
 * (`native/blood/jupiter_v2_evidence.blood`): the metadata read behind the
 * Jupiter Swap V2 shadow evidence report.
 *
 * Blood opens the ledger database reader-only through `bsqlite` and returns the
 * raw evidence JSON string stored under the metadata key. Any failure (missing
 * binary, bsqlite error/timeout, malformed document) returns null so the caller
 * takes the TypeScript read in `engine/jupiter-v2-report.ts` (logged at debug),
 * which is also the parity oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "jupiter-v2-evidence";
const logger = createLogger("blood-jupiter-v2-evidence-kernel");

const evidenceDocSchema = z.object({
  value: z.string().nullable(),
});

export interface JupiterV2EvidenceDoc {
  readonly value: string | null;
}

export interface JupiterV2EvidenceKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

function resolveBinary(deps: JupiterV2EvidenceKernelDeps): string | null {
  if (deps.binary !== undefined) return deps.binary;
  const binary = bloodBinaryPath(deps.env ?? process.env);
  return binary !== null && binary.length > 0 ? binary : null;
}

function parseDoc(text: string): JupiterV2EvidenceDoc | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = evidenceDocSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Read the metadata evidence value through the Blood kernel. Returns null when
 * the kernel is unavailable or its document is malformed so the caller can
 * fall back to the TypeScript read.
 */
export function readJupiterV2EvidenceKernel(
  dbPath: string,
  key: string,
  deps: JupiterV2EvidenceKernelDeps = {},
): JupiterV2EvidenceDoc | null {
  const binary = resolveBinary(deps);
  if (binary === null) {
    logger.debug(`[${FAMILY}] Blood binary unavailable — using the TS ledger read`);
    return null;
  }
  const text = bloodSqliteQueryText(binary, FAMILY, dbPath, deps.timeoutMs ?? 30_000, [key]);
  if (text === null) {
    logger.debug(`[${FAMILY}] Blood ledger read failed — using the TS ledger read`);
    return null;
  }
  const doc = parseDoc(text);
  if (doc === null) {
    logger.debug(`[${FAMILY}] Blood ledger document invalid — using the TS ledger read`);
    return null;
  }
  return doc;
}
