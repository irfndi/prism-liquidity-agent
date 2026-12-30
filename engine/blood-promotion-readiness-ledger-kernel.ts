/**
 * Client for the Blood read-only `promotion-readiness-ledger` subcommand
 * (`native/blood/promotion_readiness_ledger.blood`): the schema probes and
 * closed-position metadata behind the v1.0.0 graduation readiness gate.
 *
 * Blood opens the ledger database reader-only through `bsqlite` and returns the
 * `sqlite_master` table names, `PRAGMA user_version`, `MAX(_migrations.version)`
 * and the closed-position metadata rows (the integrity probe stays in the
 * TypeScript read: bsqlite has no `PRAGMA quick_check` and its
 * `integrity_check` admission walker refuses some Prism ledger schema
 * features). Numeric
 * cells travel as `printf('%!.17g', ...)` text so the IEEE-754 doubles
 * round-trip exactly. Any failure (missing binary, bsqlite error/timeout,
 * malformed or non-finite document) returns null so the caller takes the
 * TypeScript probes in `engine/promotion-readiness.ts` (logged at debug), which
 * are also the parity oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "promotion-readiness-ledger";
const logger = createLogger("blood-promotion-readiness-ledger-kernel");

const nullableText = z.string().nullable();

const positionMetaRowSchema = z.object({
  position_id: nullableText,
  opened_at: nullableText,
  closed_at: nullableText,
  position_pubkey: nullableText,
  deposited_usd: nullableText,
  realized_pnl_usd: nullableText,
  position_mode: nullableText,
});

const schemaDocSchema = z.object({
  tables: z.array(z.string()),
  schema_version: nullableText,
  user_version: nullableText,
  position_meta: z.array(positionMetaRowSchema),
});

interface PromotionReadinessMetaRow {
  readonly position_id: string | null;
  readonly opened_at: number | null;
  readonly closed_at: number | null;
  readonly position_pubkey: string | null;
  readonly deposited_usd: number | null;
  readonly realized_pnl_usd: number | null;
  readonly position_mode: string | null;
}

export interface PromotionReadinessLedgerDoc {
  readonly tables: readonly string[];
  readonly schemaVersion: number | null;
  readonly userVersion: number | null;
  readonly positionMeta: readonly PromotionReadinessMetaRow[];
}

export interface PromotionReadinessLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedMetaRow = z.infer<typeof positionMetaRowSchema>;

function resolveBinary(deps: PromotionReadinessLedgerKernelDeps): string | null {
  if (deps.binary !== undefined) return deps.binary;
  const binary = bloodBinaryPath(deps.env ?? process.env);
  return binary !== null && binary.length > 0 ? binary : null;
}

function parseNumber(text: string | null, invalid: { ok: boolean }): number | null {
  if (text === null) return null;
  if (text.trim() === "") {
    invalid.ok = false;
    return null;
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    invalid.ok = false;
    return null;
  }
  return value;
}

function toMetaRow(row: ParsedMetaRow, invalid: { ok: boolean }): PromotionReadinessMetaRow {
  return {
    position_id: row.position_id,
    opened_at: parseNumber(row.opened_at, invalid),
    closed_at: parseNumber(row.closed_at, invalid),
    position_pubkey: row.position_pubkey,
    deposited_usd: parseNumber(row.deposited_usd, invalid),
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    position_mode: row.position_mode,
  };
}

function parseDoc(text: string): PromotionReadinessLedgerDoc | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = schemaDocSchema.safeParse(json);
    if (!parsed.success) return null;
    const invalid = { ok: true };
    const doc: PromotionReadinessLedgerDoc = {
      tables: parsed.data.tables,
      schemaVersion: parseNumber(parsed.data.schema_version, invalid),
      userVersion: parseNumber(parsed.data.user_version, invalid),
      positionMeta: parsed.data.position_meta.map((row) => toMetaRow(row, invalid)),
    };
    return invalid.ok ? doc : null;
  } catch {
    return null;
  }
}

/**
 * Read the schema probes and position metadata through the Blood kernel.
 * Returns null when the kernel is unavailable or its document is malformed so
 * the caller can fall back to the TypeScript reads.
 */
export function readPromotionReadinessLedgerKernel(
  dbPath: string,
  deps: PromotionReadinessLedgerKernelDeps = {},
): PromotionReadinessLedgerDoc | null {
  const binary = resolveBinary(deps);
  if (binary === null) {
    logger.debug(`[${FAMILY}] Blood binary unavailable — using the TS ledger read`);
    return null;
  }
  const text = bloodSqliteQueryText(binary, FAMILY, dbPath, deps.timeoutMs ?? 30_000);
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
