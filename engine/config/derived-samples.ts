/**
 * Read-only synchronous measurement readers for the Tier 1 config derivations
 * (`docs/config-layers.md` §3 T1-12 / T1-16) used at config load and by
 * `prism config show`.
 *
 * The runtime keeps its own Effect reads (`getMeasuredSolCostSamples`); these
 * mirror the same queries with the same fail-open contract: a missing or
 * unreadable DB, an absent table/column, or a truncated metadata blob yields
 * no samples and the derivation keeps its documented static fallback. Nothing
 * here writes, and no value is fabricated when a sample cannot be priced.
 */
import { Database } from "bun:sqlite";
import fs from "fs";
import { z } from "zod";
import { setupCustomSQLite } from "../db.js";
import type { JsonValue } from "../services.js";

/** Confirmed exit swap-shortfall samples (fraction of notional) plus rows that
 *  carried receipt evidence but could not be priced. */
export interface ReceiptSwapShortfallSamples {
  readonly shortfallPctSamples: readonly number[];
  readonly unpricedCount: number;
}

/** Measured SOL cost samples in lamports (same shape as the runtime read). */
export interface SolCostSampleSet {
  readonly entryOverheadsLamports: readonly number[];
  readonly prepTxFeeLamports: readonly number[];
  readonly unpricedEntryOverheads: number;
  readonly unpricedPrepFees: number;
}

const EMPTY_RECEIPT_SHORTFALLS: ReceiptSwapShortfallSamples = {
  shortfallPctSamples: [],
  unpricedCount: 0,
};

const EMPTY_SOL_COSTS: SolCostSampleSet = {
  entryOverheadsLamports: [],
  prepTxFeeLamports: [],
  unpricedEntryOverheads: 0,
  unpricedPrepFees: 0,
};

const DEFAULT_RECEIPT_SHORTFALL_SAMPLE_LIMIT = 50;
export const DEFAULT_SOL_COST_SAMPLE_LIMIT = 25;

const ExitReceiptMetadataSchema = z.object({
  closeCostSource: z.string().nullish(),
  actualSwapCostUsd: z.number().finite().nullish(),
  actualExitShortfallBps: z.number().finite().nullish(),
  exitShortfallBpsActual: z.number().finite().nullish(),
  settlementShortfallBps: z.number().finite().nullish(),
});
type ExitReceiptMetadata = z.infer<typeof ExitReceiptMetadataSchema>;

const PrepFeeMetadataSchema = z.object({
  prepReceipts: z
    .array(
      z.object({
        feeUsd: z.number().finite().nullish(),
      }),
    )
    .nullish(),
});
type PrepFeeMetadata = z.infer<typeof PrepFeeMetadataSchema>;

function safeJsonParse(raw: string): JsonValue | null {
  try {
    // SAFETY: JSON.parse output is re-validated by the zod schema on use.
    const parsed = JSON.parse(raw) as JsonValue;
    return parsed ?? null;
  } catch {
    return null;
  }
}

/** Parse one metadata blob against a schema, accepting both a JSON object and a
 *  pre-stringified JSON string (legacy double-encoded rows). Never throws. */
function parseMetadata<S extends z.ZodType>(raw: string, schema: S): z.infer<S> | null {
  const parsed = safeJsonParse(raw);
  if (parsed === null) return null;
  const direct = schema.safeParse(parsed);
  if (direct.success) return direct.data;
  const inner = z.string().safeParse(parsed);
  if (!inner.success) return null;
  const nestedJson = safeJsonParse(inner.data);
  if (nestedJson === null) return null;
  const nested = schema.safeParse(nestedJson);
  return nested.success ? nested.data : null;
}

function fractionInRange(value: number): number | null {
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : null;
}

function shortfallFromReceiptCost(
  actualSwapCostUsd: number | null,
  depositedUsd: number | null,
): number | null {
  if (actualSwapCostUsd === null || depositedUsd === null) return null;
  if (!(depositedUsd > 0)) return null;
  return fractionInRange(actualSwapCostUsd / depositedUsd);
}

function shortfallFromBps(meta: ExitReceiptMetadata): number | null {
  const candidates = [
    meta.actualExitShortfallBps,
    meta.exitShortfallBpsActual,
    meta.settlementShortfallBps,
  ];
  for (const bps of candidates) {
    if (bps === null || bps === undefined) continue;
    const fraction = fractionInRange(bps / 10_000);
    if (fraction !== null) return fraction;
  }
  return null;
}

/**
 * Confirmed swap shortfall from one settled EXIT receipt, as a fraction of the
 * position notional. Receipt actuals only: `actualSwapCostUsd / depositedUsd`
 * when both are priced, else the recorded actual shortfall bps aliases (never
 * the modeled shortfall). Null when the row carries no priceable evidence.
 */
export function swapShortfallPctFromExitMetadata(
  metadata: string,
  depositedUsd: number | null,
): number | null {
  const meta = parseMetadata(metadata, ExitReceiptMetadataSchema);
  if (meta === null) return null;
  return (
    shortfallFromReceiptCost(meta.actualSwapCostUsd ?? null, depositedUsd) ?? shortfallFromBps(meta)
  );
}

/** Confirmed prep-swap fees (USD) out of one ENTER event's metadata. */
function readPrepReceiptFees(metadata: string): number[] {
  const parsed: PrepFeeMetadata | null = parseMetadata(metadata, PrepFeeMetadataSchema);
  if (parsed === null || parsed.prepReceipts == null) return [];
  const fees: number[] = [];
  for (const receipt of parsed.prepReceipts) {
    const feeUsd = receipt.feeUsd;
    if (feeUsd != null && Number.isFinite(feeUsd) && feeUsd > 0) fees.push(feeUsd);
  }
  return fees;
}

function usdAtPriceToLamports(
  usd: number | null | undefined,
  solPriceUsd: number | null | undefined,
): number | null {
  if (usd == null || solPriceUsd == null) return null;
  if (!Number.isFinite(usd) || !Number.isFinite(solPriceUsd) || usd <= 0 || solPriceUsd <= 0) {
    return null;
  }
  const lamports = (usd / solPriceUsd) * 1e9;
  return Number.isFinite(lamports) && lamports > 0 ? lamports : null;
}

function withReadOnlyDb<T>(dbPath: string, fallback: T, read: (db: Database) => T): T {
  if (!dbPath || dbPath === ":memory:" || !fs.existsSync(dbPath)) return fallback;
  try {
    // Same pin as the DB sidecar reader: config load often touches SQLite
    // first, and the extension-capable SQLite must be installed before that.
    setupCustomSQLite();
    const db = new Database(dbPath);
    try {
      return read(db);
    } catch {
      return fallback;
    } finally {
      db.close();
    }
  } catch {
    return fallback;
  }
}

/**
 * Recent settled EXIT receipts carrying confirmed swap-shortfall evidence,
 * newest first. Rows whose metadata could not be priced count as unpriced so
 * the provenance distinguishes "no receipts" from "receipts were unreadable".
 */
export function readSettledSwapShortfallSamplesSync(
  dbPath: string,
  limit: number = DEFAULT_RECEIPT_SHORTFALL_SAMPLE_LIMIT,
): ReceiptSwapShortfallSamples {
  const bounded = Math.max(1, Math.floor(limit));
  return withReadOnlyDb(dbPath, EMPTY_RECEIPT_SHORTFALLS, (db) => {
    // SAFETY: the SELECT projection pins both column types (TEXT, REAL/null).
    const rows = db
      .query(
        `SELECT e.metadata AS metadata, p.deposited_usd AS deposited_usd
           FROM position_events e
           LEFT JOIN positions p ON p.position_id = e.position_id
          WHERE e.event = 'EXIT' AND e.metadata IS NOT NULL
            AND (e.metadata LIKE '%SwapCostUsd%' OR e.metadata LIKE '%ShortfallBps%')
          ORDER BY e.created_at DESC
          LIMIT ?`,
      )
      .all(bounded) as Array<{ metadata: string | null; deposited_usd: number | null }>;
    const shortfallPctSamples: number[] = [];
    let unpricedCount = 0;
    for (const row of rows) {
      if (row.metadata === null) continue;
      const deposited =
        row.deposited_usd !== null && Number.isFinite(Number(row.deposited_usd))
          ? Number(row.deposited_usd)
          : null;
      const sample = swapShortfallPctFromExitMetadata(row.metadata, deposited);
      if (sample === null) {
        unpricedCount++;
        continue;
      }
      shortfallPctSamples.push(sample);
    }
    return { shortfallPctSamples, unpricedCount };
  });
}

/**
 * Measured SOL cost samples (lamports) for the T1-16 reserve derivation: entry
 * overheads from `positions` and per-transaction prep fees from ENTER event
 * receipts, each priced at the SOL price recorded when it was measured.
 *
 * Entry overheads are LIVE-only (`position_pubkey IS NOT NULL`): paper rows
 * carry a MODELED non-refundable fee/slippage estimate with no rent, which is
 * not a measured native-cost sample.
 */
export function readSolCostSamplesSync(
  dbPath: string,
  limit: number = DEFAULT_SOL_COST_SAMPLE_LIMIT,
): SolCostSampleSet {
  const bounded = Math.max(1, Math.floor(limit));
  return withReadOnlyDb(dbPath, EMPTY_SOL_COSTS, (db) => {
    // SAFETY: the SELECT projection pins both column types (REAL/null).
    const overheadRows = db
      .query(
        `SELECT entry_overhead_usd AS overhead, entry_sol_price_usd AS sol_price
           FROM positions
          WHERE entry_overhead_usd IS NOT NULL AND entry_overhead_usd > 0
            AND position_pubkey IS NOT NULL
          ORDER BY timestamp DESC
          LIMIT ?`,
      )
      .all(bounded) as Array<{ overhead: number | null; sol_price: number | null }>;
    const entryOverheadsLamports: number[] = [];
    let unpricedEntryOverheads = 0;
    for (const row of overheadRows) {
      const lamports = usdAtPriceToLamports(row.overhead, row.sol_price);
      if (lamports === null) {
        unpricedEntryOverheads++;
        continue;
      }
      entryOverheadsLamports.push(lamports);
    }
    // SAFETY: the SELECT projection pins both column types (TEXT/REAL).
    const eventRows = db
      .query(
        `SELECT e.metadata AS metadata, p.entry_sol_price_usd AS sol_price
           FROM position_events e
           LEFT JOIN positions p ON p.position_id = e.position_id
          WHERE e.event = 'ENTER' AND e.metadata IS NOT NULL
            AND e.metadata LIKE '%feeUsd%'
          ORDER BY e.created_at DESC
          LIMIT ?`,
      )
      .all(bounded) as Array<{ metadata: string | null; sol_price: number | null }>;
    const prepTxFeeLamports: number[] = [];
    let unpricedPrepFees = 0;
    for (const row of eventRows) {
      if (row.metadata === null) continue;
      for (const feeUsd of readPrepReceiptFees(row.metadata)) {
        const lamports = usdAtPriceToLamports(feeUsd, row.sol_price);
        if (lamports === null) {
          unpricedPrepFees++;
          continue;
        }
        prepTxFeeLamports.push(lamports);
      }
    }
    return {
      entryOverheadsLamports,
      prepTxFeeLamports,
      unpricedEntryOverheads,
      unpricedPrepFees,
    };
  });
}
