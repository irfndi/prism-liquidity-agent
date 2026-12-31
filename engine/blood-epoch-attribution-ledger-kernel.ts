/**
 * Client for the Blood read-only `epoch-attribution-ledger` subcommand
 * (`native/blood/epoch_attribution_ledger.blood`): the config_history /
 * deploy_epoch metadata values, closed positions and EXIT audit rows behind
 * `prism forensics --epoch-attribution`.
 *
 * Blood opens the ledger database reader-only through `bsqlite` and returns
 * the raw ledger inputs; numeric cells travel as `printf('%!.17g', ...)` text
 * so IEEE-754 doubles round-trip exactly. This client parses the metadata
 * payloads with the same schema decoders as the TypeScript read and hands the
 * rows to `buildEpochAttributionReport` (which owns the supersession pass,
 * sanitized snapshot diff and NULL-safe aggregation). Any failure (missing
 * binary, bsqlite error/timeout, malformed document) returns null so the
 * caller falls back to the schema-aware TypeScript SQLite read in
 * `engine/config-epoch-attribution.ts`, which is also the parity oracle.
 *
 * The TS writer, migrations and every ledger write stay TypeScript.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";
import { parseConfigHistoryEvent, type ConfigHistoryEvent } from "./config-history.js";
import { parseDeployEpochMarker, type DeployEpochMarker } from "./deploy-epochs.js";
import type {
  EpochAttributionAuditRow,
  EpochAttributionPositionRow,
} from "./config-epoch-attribution.js";

const FAMILY = "epoch-attribution-ledger";
const logger = createLogger("blood-epoch-attribution-ledger-kernel");

const nullableText = z.string().nullable();

const positionRowSchema = z.object({
  position_id: nullableText,
  pool_address: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  cumulative_fees_claimed_usd: nullableText,
});

const auditRowSchema = z.object({
  position_id: nullableText,
  action: nullableText,
  reasoning: nullableText,
  timestamp: nullableText,
  executed: nullableText,
});

const ledgerDocSchema = z.object({
  deploy_epochs: z.array(z.string()),
  config_history: z.array(z.string()),
  positions: z.array(positionRowSchema),
  audit: z.array(auditRowSchema),
});

interface EpochAttributionLedgerRows {
  readonly deployEpochs: DeployEpochMarker[];
  readonly configHistoryEvents: ConfigHistoryEvent[];
  readonly positions: EpochAttributionPositionRow[];
  readonly auditRows: EpochAttributionAuditRow[];
}

export interface EpochAttributionLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedPositionRow = z.infer<typeof positionRowSchema>;
type ParsedAuditRow = z.infer<typeof auditRowSchema>;

function resolveBinary(deps: EpochAttributionLedgerKernelDeps): string | null {
  if (deps.binary !== undefined) return deps.binary;
  const binary = bloodBinaryPath(deps.env ?? process.env);
  return binary !== null && binary.length > 0 ? binary : null;
}

function parseLedgerDoc(text: string): z.infer<typeof ledgerDocSchema> | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = ledgerDocSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parsedNumber(text: string | null): number | null {
  if (text === null) return null;
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function toPositionRow(row: ParsedPositionRow): EpochAttributionPositionRow | null {
  const closedAtMs = parsedNumber(row.closed_at);
  if (closedAtMs === null) return null;
  return {
    positionId: row.position_id,
    poolAddress: row.pool_address,
    closedAtMs,
    realizedPnlUsd: parsedNumber(row.realized_pnl_usd),
    cumulativeFeesClaimedUsd: parsedNumber(row.cumulative_fees_claimed_usd) ?? 0,
  };
}

function toExecutedFlag(text: string | null): boolean {
  if (text === null) return false;
  const value = Number(text);
  if (Number.isFinite(value)) return value !== 0;
  return text.length > 0;
}

function toAuditRow(row: ParsedAuditRow): EpochAttributionAuditRow {
  return {
    positionId: row.position_id,
    action: row.action ?? "",
    reasoning: row.reasoning ?? "",
    timestamp: parsedNumber(row.timestamp) ?? 0,
    executed: toExecutedFlag(row.executed),
  };
}

function parseDeployEpochs(raws: ReadonlyArray<string>): DeployEpochMarker[] {
  const deployEpochs: DeployEpochMarker[] = [];
  for (const raw of raws) {
    const parsed = parseDeployEpochMarker(raw);
    if (parsed !== null) deployEpochs.push(parsed);
  }
  return deployEpochs;
}

function parseConfigHistory(raws: ReadonlyArray<string>): ConfigHistoryEvent[] {
  const configHistoryEvents: ConfigHistoryEvent[] = [];
  for (const raw of raws) {
    const parsed = parseConfigHistoryEvent(raw);
    if (parsed !== null) configHistoryEvents.push(parsed);
  }
  return configHistoryEvents;
}

interface CollectedPositions {
  readonly positions: EpochAttributionPositionRow[];
  readonly closedIds: Set<string>;
}

function collectPositions(rows: ReadonlyArray<ParsedPositionRow>): CollectedPositions {
  const positions: EpochAttributionPositionRow[] = [];
  const closedIds = new Set<string>();
  for (const row of rows) {
    const parsed = toPositionRow(row);
    if (parsed === null) continue;
    positions.push(parsed);
    if (parsed.positionId !== null && parsed.positionId.length > 0) {
      closedIds.add(parsed.positionId);
    }
  }
  return { positions, closedIds };
}

function collectAuditRows(
  rows: ReadonlyArray<ParsedAuditRow>,
  closedIds: ReadonlySet<string>,
): EpochAttributionAuditRow[] {
  const auditRows: EpochAttributionAuditRow[] = [];
  for (const row of rows) {
    if (row.position_id === null || !closedIds.has(row.position_id)) continue;
    auditRows.push(toAuditRow(row));
  }
  return auditRows;
}

function docToRows(doc: z.infer<typeof ledgerDocSchema>): EpochAttributionLedgerRows {
  const deployEpochs = parseDeployEpochs(doc.deploy_epochs);
  const configHistoryEvents = parseConfigHistory(doc.config_history);
  const { positions, closedIds } = collectPositions(doc.positions);
  const auditRows = collectAuditRows(doc.audit, closedIds);
  return { deployEpochs, configHistoryEvents, positions, auditRows };
}

/**
 * Read the epoch attribution ledger inputs through the Blood kernel. Returns
 * null when the kernel is unavailable or its document is malformed so the
 * caller can fall back to the TypeScript SQLite read.
 */
export function readEpochAttributionLedgerRowsKernel(
  dbPath: string,
  deps: EpochAttributionLedgerKernelDeps = {},
): EpochAttributionLedgerRows | null {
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
  const doc = parseLedgerDoc(text);
  if (doc === null) {
    logger.debug(`[${FAMILY}] Blood ledger document invalid — using the TS ledger read`);
    return null;
  }
  return docToRows(doc);
}
