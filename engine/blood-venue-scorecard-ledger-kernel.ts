/**
 * Client for the Blood read-only ledger subcommands behind
 * `prism forensics --venue-scorecard`:
 *
 * - `venue-scorecard-ledger` (`native/blood/venue_scorecard_ledger.blood`):
 *   the Prism ledger read for the Meteora DLMM Classic paper closes and the
 *   isolated DLMM Pro / Raydium CLMM / Orca Whirlpool paper books.
 * - `venue-scorecard-damm-ledger`: the offline `ops/damm-recorder.ts` capture
 *   read (`pools` + `bars`, schema-aware for `fee_rate_ppm` / `fees_usd`).
 *
 * Blood opens each database reader-only through `bsqlite`; numeric cells
 * travel as `printf('%!.17g', ...)` text so IEEE-754 doubles round-trip
 * exactly. Any failure (missing binary, bsqlite error/timeout, malformed or
 * non-finite document) returns null so the caller takes the schema-aware
 * TypeScript reads in `engine/venue-scorecard.ts` (logged at debug), which are
 * also the parity oracles.
 */
import { z } from "zod";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { bloodSqliteQueryText } from "./blood-binary.js";
import { createLogger } from "./logger.js";

const FAMILY = "venue-scorecard-ledger";
const DAMM_FAMILY = "venue-scorecard-damm-ledger";
const logger = createLogger("blood-venue-scorecard-ledger-kernel");

const nullableText = z.string().nullable();

const bookRowSchema = z.object({
  position_id: nullableText,
  opened_at: nullableText,
  closed_at: nullableText,
  realized_pnl_usd: nullableText,
  fees_usd: nullableText,
  deposited_usd: nullableText,
});

const ledgerDocSchema = z.object({
  classic: z.array(bookRowSchema),
  dlmm_pro: z.array(bookRowSchema),
  raydium: z.array(bookRowSchema),
  orca: z.array(bookRowSchema),
});

const dammPoolRowSchema = z.object({
  address: nullableText,
  created_at_ms: nullableText,
  dex_liquidity_usd: nullableText,
  fee_rate_ppm: nullableText,
});

const dammBarRowSchema = z.object({
  pool: nullableText,
  ts_sec: nullableText,
  close: nullableText,
  volume_usd: nullableText,
  fees_usd: nullableText,
});

const dammLedgerDocSchema = z.object({
  pools: z.array(dammPoolRowSchema),
  bars: z.array(dammBarRowSchema),
});

export interface VenueScorecardBookDbRow {
  readonly position_id: string;
  readonly opened_at: number | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly fees_usd: number | null;
  readonly deposited_usd: number | null;
}

export interface VenueScorecardLedgerRows {
  readonly classic: VenueScorecardBookDbRow[];
  readonly dlmmPro: VenueScorecardBookDbRow[];
  readonly raydium: VenueScorecardBookDbRow[];
  readonly orca: VenueScorecardBookDbRow[];
}

export interface VenueScorecardDammPoolDbRow {
  readonly address: string;
  readonly created_at_ms: number | null;
  readonly dex_liquidity_usd: number | null;
  readonly fee_rate_ppm: number | null;
}

export interface VenueScorecardDammBarDbRow {
  readonly pool: string;
  readonly ts_sec: number;
  readonly close: number;
  readonly volume_usd: number;
  readonly fees_usd: number | null;
}

export interface VenueScorecardDammLedgerRows {
  readonly pools: VenueScorecardDammPoolDbRow[];
  readonly bars: VenueScorecardDammBarDbRow[];
}

export interface VenueScorecardLedgerKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

type ParsedBookRow = z.infer<typeof bookRowSchema>;
type ParsedDammPoolRow = z.infer<typeof dammPoolRowSchema>;
type ParsedDammBarRow = z.infer<typeof dammBarRowSchema>;

function resolveBinary(deps: VenueScorecardLedgerKernelDeps): string | null {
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

function parseRequiredText(text: string | null, invalid: { ok: boolean }): string {
  if (text === null) {
    invalid.ok = false;
    return "";
  }
  return text;
}

function toBookDbRow(row: ParsedBookRow): VenueScorecardBookDbRow | null {
  const invalid = { ok: true };
  const positionId = parseRequiredText(row.position_id, invalid);
  const dbRow: VenueScorecardBookDbRow = {
    position_id: positionId,
    opened_at: parseNumber(row.opened_at, invalid),
    closed_at: parseNumber(row.closed_at, invalid),
    realized_pnl_usd: parseNumber(row.realized_pnl_usd, invalid),
    fees_usd: parseNumber(row.fees_usd, invalid),
    deposited_usd: parseNumber(row.deposited_usd, invalid),
  };
  return invalid.ok ? dbRow : null;
}

function toBookDbRows(rows: ReadonlyArray<ParsedBookRow>): VenueScorecardBookDbRow[] | null {
  const out: VenueScorecardBookDbRow[] = [];
  for (const row of rows) {
    const parsed = toBookDbRow(row);
    if (parsed === null) {
      logger.debug(`[${FAMILY}] Blood book row unparseable — using the TS ledger read`);
      return null;
    }
    out.push(parsed);
  }
  return out;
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

function parseDammLedgerDoc(text: string): z.infer<typeof dammLedgerDocSchema> | null {
  try {
    const json: unknown = JSON.parse(text);
    const parsed = dammLedgerDocSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Read the venue paper-book rows through the Blood kernel. Returns null when
 * the kernel is unavailable or its document is malformed so the caller can
 * fall back to the TypeScript read.
 */
export function readVenueScorecardLedgerRowsKernel(
  dbPath: string,
  deps: VenueScorecardLedgerKernelDeps = {},
): VenueScorecardLedgerRows | null {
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
  const classic = toBookDbRows(doc.classic);
  const dlmmPro = toBookDbRows(doc.dlmm_pro);
  const raydium = toBookDbRows(doc.raydium);
  const orca = toBookDbRows(doc.orca);
  if (classic === null || dlmmPro === null || raydium === null || orca === null) return null;
  return { classic, dlmmPro, raydium, orca };
}

function toDammPoolRow(row: ParsedDammPoolRow): VenueScorecardDammPoolDbRow | null {
  const invalid = { ok: true };
  const address = parseRequiredText(row.address, invalid);
  const dbRow: VenueScorecardDammPoolDbRow = {
    address,
    created_at_ms: parseNumber(row.created_at_ms, invalid),
    dex_liquidity_usd: parseNumber(row.dex_liquidity_usd, invalid),
    fee_rate_ppm: parseNumber(row.fee_rate_ppm, invalid),
  };
  if (!invalid.ok || address.length === 0) return null;
  return dbRow;
}

function toDammBarRow(row: ParsedDammBarRow): VenueScorecardDammBarDbRow | null {
  const invalid = { ok: true };
  const pool = parseRequiredText(row.pool, invalid);
  const tsSec = parseNumber(row.ts_sec, invalid);
  const close = parseNumber(row.close, invalid);
  const volumeUsd = parseNumber(row.volume_usd, invalid);
  if (!invalid.ok || pool.length === 0 || tsSec === null || close === null || volumeUsd === null) {
    return null;
  }
  return {
    pool,
    ts_sec: tsSec,
    close,
    volume_usd: volumeUsd,
    fees_usd: parseNumber(row.fees_usd, invalid),
  };
}

/**
 * Read the offline DAMM v2 recorder capture (`pools` + `bars`) through the
 * Blood kernel. Returns null when the kernel is unavailable or its document is
 * malformed so the caller can fall back to the TypeScript read.
 */
export function readVenueScorecardDammLedgerRowsKernel(
  dbPath: string,
  deps: VenueScorecardLedgerKernelDeps = {},
): VenueScorecardDammLedgerRows | null {
  const binary = resolveBinary(deps);
  if (binary === null) {
    logger.debug(`[${DAMM_FAMILY}] Blood binary unavailable — using the TS ledger read`);
    return null;
  }
  const text = bloodSqliteQueryText(binary, DAMM_FAMILY, dbPath, deps.timeoutMs ?? 30_000);
  if (text === null) {
    logger.debug(`[${DAMM_FAMILY}] Blood ledger read failed — using the TS ledger read`);
    return null;
  }
  const doc = parseDammLedgerDoc(text);
  if (doc === null) {
    logger.debug(`[${DAMM_FAMILY}] Blood ledger document invalid — using the TS ledger read`);
    return null;
  }
  const pools: VenueScorecardDammPoolDbRow[] = [];
  for (const row of doc.pools) {
    const pool = toDammPoolRow(row);
    if (pool === null) {
      logger.debug(`[${DAMM_FAMILY}] Blood pool row unparseable — using the TS ledger read`);
      return null;
    }
    pools.push(pool);
  }
  const bars: VenueScorecardDammBarDbRow[] = [];
  for (const row of doc.bars) {
    const bar = toDammBarRow(row);
    if (bar === null) {
      logger.debug(`[${DAMM_FAMILY}] Blood bar row unparseable — using the TS ledger read`);
      return null;
    }
    bars.push(bar);
  }
  return { pools, bars };
}
