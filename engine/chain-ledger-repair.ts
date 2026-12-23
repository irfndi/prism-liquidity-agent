/**
 * Chain-evidence ledger repair: reconstruct missing realized PnL (USD + SOL)
 * on unpriced/legacy closed rows from on-chain transaction evidence priced
 * at event time — never from the Meteora Data API gross figures, which do
 * not know swap costs, settlement slippage, rent, or gas.
 *
 * Two candidate shapes, both fail-closed (any missing/ambiguous leg leaves
 * the row untouched with an explicit skip reason):
 *
 * 1. **Stored-deposit rows** (`deposited_usd > 0`, realized NULL): the cost
 *    basis is on the row. The gross withdrawal comes from EXIT metadata when
 *    present, else from the exit transaction's wallet delta (pool token legs
 *    + native delta, each priced at its own event time). Entry overhead is
 *    the stored measured value, else reconstructed from the entry tx native
 *    spend minus the SOL deposit leg plus prep-receipt slippage/fees — the
 *    same derivation `overhead-repair.ts` uses, so the audit identity
 *    `realized = netWithdrawn + priorFees + rewards − deposit − modeledCosts`
 *    holds with like-measured sides.
 * 2. **Backfill rows** (`tx_history_backfill`, stored deposit 0): the deposit
 *    is reconstructed from the entry tx wallet delta. Every entry token
 *    delta must be a negative pool-leg outflow and every exit token delta a
 *    positive pool-leg inflow (a bundled swap or any non-pool leg skips the
 *    row); a native-SOL deposit leg that cannot be separated from entry
 *    overhead also skips. Interim claim signatures skip (fees cannot be
 *    attributed reliably from deltas alone).
 *
 * Empty reaps are never candidates (nothing was withdrawn — quarantine, see
 * `ledger-classification.ts`). Paper rows carry no chain evidence and are
 * excluded. Pricing is event-time only: the injected book (Pyth historical
 * for SOL/USDC/USDT, Gecko pool OHLCV otherwise in production) or the stored
 * event-time SOL prices; a missing price for a nonzero leg skips the row.
 * The SOL twin stays NULL exactly when USD is repaired but a SOL price is
 * unknown. Apply is one transaction, guarded on `realized_pnl_usd IS NULL`,
 * and idempotent: repaired rows are priced, so a second run plans nothing.
 * Preview (`apply: false`) writes nothing.
 */

import type { Database } from "bun:sqlite";
import { Schema } from "effect";
import { SOL_MINT } from "./constants.js";
import type { WalletTransactionDelta } from "./helius-transactions.js";
import {
  classifyLedgerRow,
  emptyQuarantineByReason,
  type LedgerQuarantineSummary,
} from "./ledger-classification.js";
import { readSnapshotMintPair, type SnapshotMintPair } from "./overhead-repair.js";
import { computeRealizedPnlSol, hasMeasuredEntryOverhead } from "./pnl.js";

export interface ChainLedgerRepairChain {
  /** Wallet deltas by signature (keyless RPC primary, enhanced optional). */
  fetchWalletDeltas(
    signatures: readonly string[],
  ): Promise<ReadonlyMap<string, WalletTransactionDelta>>;
  /**
   * Event-time USD price for one mint at one instant. `poolAddress` is the
   * candidate's pool (the Gecko pool-OHLCV fallback prices pool legs).
   * Null = unknown — the caller fails closed for any nonzero leg.
   */
  getPriceUsd(mint: string, timestampMs: number, poolAddress: string): Promise<number | null>;
}

export interface ChainLedgerRepairPlan {
  readonly positionId: string;
  readonly depositedUsd: number;
  readonly entryOverheadUsd: number;
  /** Gross withdrawal before entry-overhead subtraction (pnl-audit provenance). */
  readonly grossWithdrawnUsd: number;
  /** Net withdrawal stored on the EXIT event (`value_usd`). */
  readonly withdrawnUsd: number;
  readonly modeledCostsUsd: number;
  readonly realizedPnlUsd: number;
  readonly realizedPnlSol: number | null;
  readonly entrySolPriceUsd: number | null;
  readonly exitSolPriceUsd: number | null;
  readonly source: "stored-deposit" | "reconstructed-deposit";
}

export interface ChainLedgerRepairReport {
  readonly candidates: number;
  readonly repairable: number;
  readonly applied: number;
  readonly skipped: ReadonlyArray<{ readonly positionId: string; readonly reason: string }>;
  readonly plans: ReadonlyArray<ChainLedgerRepairPlan>;
  /** Unpriced live rows excluded as quarantined (empty reaps) with reasons. */
  readonly quarantined: LedgerQuarantineSummary;
}

interface RepairCandidate {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly closedAt: number | null;
  readonly depositedUsd: number | null;
  readonly entryOverheadUsd: number | null;
  readonly entryAmountXUsd: number | null;
  readonly entryAmountYUsd: number | null;
  readonly entrySolPriceUsd: number | null;
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly sweepFeeUsd: number;
  readonly enterMetadata: string | null;
  readonly exitMetadata: string | null;
  readonly grossWithdrawnUsd: number | null;
  readonly withdrawnUsd: number | null;
  readonly modeledCostsUsd: number | null;
  readonly exitSolPriceUsd: number | null;
  readonly emptyReap: boolean;
  readonly provenanceKind: string | null;
  readonly repaired: boolean;
}

type PlanAttempt =
  | { readonly ok: true; readonly plan: ChainLedgerRepairPlan }
  | { readonly ok: false; readonly positionId: string; readonly reason: string };

// ─── ENTER/EXIT metadata views ───────────────────────────────────────────────

const NullableNumberSchema = Schema.Union([Schema.Number, Schema.Null]);
const SignatureListSchema = Schema.Array(Schema.String);
const PrepReceiptSchema = Schema.Struct({
  inputMint: Schema.String,
  inputAmountAtomic: Schema.String,
  acquiredAmountAtomic: Schema.String,
  txSignature: Schema.String,
  inputUsd: Schema.optional(NullableNumberSchema),
  acquiredUsd: Schema.optional(NullableNumberSchema),
  feeUsd: Schema.optional(NullableNumberSchema),
});
const EnterMetadataSchema = Schema.Struct({
  kind: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
  txSignature: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
  txSignatures: Schema.optional(SignatureListSchema),
  claimSignatures: Schema.optional(SignatureListSchema),
  prepReceipts: Schema.optional(Schema.Array(PrepReceiptSchema)),
});
const ExitMetadataSchema = Schema.Struct({
  kind: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
  txSignature: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
  txSignatures: Schema.optional(SignatureListSchema),
  grossWithdrawnUsd: Schema.optional(NullableNumberSchema),
  modeledCostsUsd: Schema.optional(NullableNumberSchema),
  exitSolPriceUsd: Schema.optional(NullableNumberSchema),
  emptyReap: Schema.optional(Schema.Union([Schema.Boolean, Schema.Null])),
  chainLedgerRepaired: Schema.optional(Schema.Union([Schema.Number, Schema.Boolean, Schema.Null])),
});

interface PrepReceiptView {
  readonly inputMint: string;
  readonly inputAmountAtomic: bigint;
  readonly acquiredAmountAtomic: bigint;
  readonly txSignature: string;
  readonly inputUsd: number | null;
  readonly acquiredUsd: number | null;
  readonly feeUsd: number | null;
}

interface EnterMetadataView {
  readonly kind: string | null;
  readonly txSignature: string | null;
  readonly txSignatures: readonly string[];
  readonly claimSignatures: readonly string[];
  readonly prepReceipts: readonly PrepReceiptView[];
}

interface ExitMetadataView {
  readonly kind: string | null;
  readonly txSignature: string | null;
  readonly txSignatures: readonly string[];
  readonly grossWithdrawnUsd: number | null;
  readonly modeledCostsUsd: number | null;
  readonly exitSolPriceUsd: number | null;
  readonly emptyReap: boolean;
  readonly repaired: boolean;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function parseAtomicString(raw: string): bigint | null {
  if (raw.trim().length === 0) return null;
  try {
    return BigInt(raw.trim());
  } catch {
    return null;
  }
}

const EnterMetadataJson = Schema.fromJsonString(EnterMetadataSchema);
const ExitMetadataJson = Schema.fromJsonString(ExitMetadataSchema);

function decodeEnterMetadataJson(
  raw: string,
): Schema.Schema.Type<typeof EnterMetadataSchema> | null {
  try {
    return Schema.decodeUnknownSync(EnterMetadataJson)(raw);
  } catch {
    return null;
  }
}

function decodeExitMetadataJson(raw: string): Schema.Schema.Type<typeof ExitMetadataSchema> | null {
  try {
    return Schema.decodeUnknownSync(ExitMetadataJson)(raw);
  } catch {
    return null;
  }
}

function nonEmptyOrNull(value: string | null | undefined): string | null {
  return value != null && value.length > 0 ? value : null;
}

function toPrepReceiptView(receipt: {
  readonly inputMint: string;
  readonly inputAmountAtomic: string;
  readonly acquiredAmountAtomic: string;
  readonly txSignature: string;
  readonly inputUsd?: number | null | undefined;
  readonly acquiredUsd?: number | null | undefined;
  readonly feeUsd?: number | null | undefined;
}): PrepReceiptView | null {
  const inputAmountAtomic = parseAtomicString(receipt.inputAmountAtomic);
  const acquiredAmountAtomic = parseAtomicString(receipt.acquiredAmountAtomic);
  if (
    inputAmountAtomic === null ||
    acquiredAmountAtomic === null ||
    receipt.txSignature.length === 0
  ) {
    return null;
  }
  return {
    inputMint: receipt.inputMint,
    inputAmountAtomic,
    acquiredAmountAtomic,
    txSignature: receipt.txSignature,
    inputUsd: finiteOrNull(receipt.inputUsd),
    acquiredUsd: finiteOrNull(receipt.acquiredUsd),
    feeUsd: finiteOrNull(receipt.feeUsd),
  };
}

function parseEnterMetadata(raw: string | null): EnterMetadataView | null {
  if (raw === null || raw.length === 0) return null;
  const parsed = decodeEnterMetadataJson(raw);
  if (parsed === null) return null;
  const receipts: PrepReceiptView[] = [];
  for (const receipt of parsed.prepReceipts ?? []) {
    const view = toPrepReceiptView(receipt);
    if (view === null) return null;
    receipts.push(view);
  }
  return {
    kind: nonEmptyOrNull(parsed.kind),
    txSignature: nonEmptyOrNull(parsed.txSignature),
    txSignatures: parsed.txSignatures ?? [],
    claimSignatures: parsed.claimSignatures ?? [],
    prepReceipts: receipts,
  };
}

function parseExitMetadata(raw: string | null): ExitMetadataView | null {
  if (raw === null || raw.length === 0) return null;
  const parsed = decodeExitMetadataJson(raw);
  if (parsed === null) return null;
  return {
    kind: nonEmptyOrNull(parsed.kind),
    txSignature: nonEmptyOrNull(parsed.txSignature),
    txSignatures: parsed.txSignatures ?? [],
    grossWithdrawnUsd: finiteOrNull(parsed.grossWithdrawnUsd),
    modeledCostsUsd: finiteOrNull(parsed.modeledCostsUsd),
    exitSolPriceUsd: finiteOrNull(parsed.exitSolPriceUsd),
    emptyReap: parsed.emptyReap === true,
    repaired: parsed.chainLedgerRepaired === 1 || parsed.chainLedgerRepaired === true,
  };
}

function cleanSignatures(signatures: readonly string[]): string[] {
  return [
    ...new Set(
      signatures.filter(
        (signature) =>
          signature.length > 0 &&
          signature !== "batch-confirmed" &&
          signature !== "empty-reap" &&
          !signature.startsWith("exit-sweep:"),
      ),
    ),
  ];
}

function entrySignaturesOf(metadata: EnterMetadataView): string[] {
  return cleanSignatures([
    ...(metadata.txSignature !== null ? [metadata.txSignature] : []),
    ...metadata.txSignatures,
  ]);
}

function exitSignaturesOf(metadata: ExitMetadataView): string[] {
  return cleanSignatures([
    ...(metadata.txSignature !== null ? [metadata.txSignature] : []),
    ...metadata.txSignatures,
  ]);
}

// ─── Candidate read ──────────────────────────────────────────────────────────

function tableHasColumn(db: Database, table: string, column: string): boolean {
  // SAFETY: PRAGMA table_info rows always carry a `name` TEXT column.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function positionColumnExpr(db: Database, column: string, alias: string): string {
  return tableHasColumn(db, "positions", column) ? `p.${column}` : `NULL AS ${alias}`;
}

interface CandidateDbRow {
  readonly position_id: string;
  readonly pool_address: string;
  readonly closed_at: number | null;
  readonly deposited_usd: number | null;
  readonly entry_overhead_usd: number | null;
  readonly entry_amount_x_usd: number | null;
  readonly entry_amount_y_usd: number | null;
  readonly entry_sol_price_usd: number | null;
  readonly token_x_mint: string | null;
  readonly token_y_mint: string | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly cumulative_rewards_claimed_usd: number | null;
  readonly sweep_fee_usd: number | null;
  readonly enter_metadata: string | null;
  readonly exit_metadata: string | null;
  readonly gross_withdrawn_usd: number | null;
  readonly withdrawn_usd: number | null;
  readonly modeled_costs_usd: number | null;
  readonly exit_sol_price_usd: number | null;
  readonly empty_reap: number | null;
  readonly exit_kind: string | null;
  readonly enter_kind: string | null;
  readonly repaired_flag: number | null;
}

function normalizeMint(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

interface ResolvedMintPair {
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
}

function mergeWithSnapshot(
  currentX: string | null,
  currentY: string | null,
  snapshot: SnapshotMintPair,
): ResolvedMintPair {
  const xConsistent = currentX === null || currentX === snapshot.tokenXMint;
  const yConsistent = currentY === null || currentY === snapshot.tokenYMint;
  if (!xConsistent || !yConsistent) return { tokenXMint: currentX, tokenYMint: currentY };
  return {
    tokenXMint: currentX ?? snapshot.tokenXMint,
    tokenYMint: currentY ?? snapshot.tokenYMint,
  };
}

function resolveMints(
  db: Database,
  row: CandidateDbRow,
  cache: Map<string, SnapshotMintPair | null>,
): ResolvedMintPair {
  const currentX = normalizeMint(row.token_x_mint);
  const currentY = normalizeMint(row.token_y_mint);
  if (currentX !== null && currentY !== null) return { tokenXMint: currentX, tokenYMint: currentY };
  if (!cache.has(row.pool_address))
    cache.set(row.pool_address, readSnapshotMintPair(db, row.pool_address));
  const snapshot = cache.get(row.pool_address) ?? null;
  if (snapshot === null) return { tokenXMint: currentX, tokenYMint: currentY };
  return mergeWithSnapshot(currentX, currentY, snapshot);
}

function readRepairCandidates(db: Database): RepairCandidate[] {
  // SAFETY: the SELECT projects the declared columns and matches CandidateDbRow.
  const rows = db
    .query(
      `SELECT p.position_id, p.pool_address, p.closed_at, p.deposited_usd,
              ${positionColumnExpr(db, "entry_overhead_usd", "entry_overhead_usd")},
              ${positionColumnExpr(db, "entry_amount_x_usd", "entry_amount_x_usd")},
              ${positionColumnExpr(db, "entry_amount_y_usd", "entry_amount_y_usd")},
              ${positionColumnExpr(db, "entry_sol_price_usd", "entry_sol_price_usd")},
              ${positionColumnExpr(db, "token_x_mint", "token_x_mint")},
              ${positionColumnExpr(db, "token_y_mint", "token_y_mint")},
              ${positionColumnExpr(db, "cumulative_fees_claimed_usd", "cumulative_fees_claimed_usd")},
              ${positionColumnExpr(db, "cumulative_rewards_claimed_usd", "cumulative_rewards_claimed_usd")},
              (SELECT e.metadata FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'ENTER'
                 ORDER BY e.created_at, e.id LIMIT 1) AS enter_metadata,
              (SELECT e.metadata FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS exit_metadata,
              (SELECT json_extract(e.metadata, '$.grossWithdrawnUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS gross_withdrawn_usd,
              (SELECT e.value_usd FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS withdrawn_usd,
              (SELECT json_extract(e.metadata, '$.modeledCostsUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS modeled_costs_usd,
              (SELECT json_extract(e.metadata, '$.exitSolPriceUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS exit_sol_price_usd,
              (SELECT json_extract(e.metadata, '$.emptyReap') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS empty_reap,
              (SELECT json_extract(e.metadata, '$.kind') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS exit_kind,
              (SELECT json_extract(e.metadata, '$.kind') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'ENTER'
                 ORDER BY e.created_at, e.id LIMIT 1) AS enter_kind,
              (SELECT json_extract(e.metadata, '$.chainLedgerRepaired') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS repaired_flag,
              (SELECT COALESCE(SUM(e.fees_usd), 0) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep') AS sweep_fee_usd
         FROM positions p
        WHERE p.closed_at IS NOT NULL AND p.realized_pnl_usd IS NULL
          AND p.position_pubkey IS NOT NULL
        ORDER BY p.closed_at, p.position_id`,
    )
    .all() as CandidateDbRow[];
  const mintCache = new Map<string, SnapshotMintPair | null>();
  return rows.map((row) => {
    const mints = resolveMints(db, row, mintCache);
    return {
      positionId: row.position_id,
      poolAddress: row.pool_address,
      closedAt: row.closed_at,
      depositedUsd: row.deposited_usd,
      entryOverheadUsd: row.entry_overhead_usd,
      entryAmountXUsd: row.entry_amount_x_usd,
      entryAmountYUsd: row.entry_amount_y_usd,
      entrySolPriceUsd: row.entry_sol_price_usd,
      tokenXMint: mints.tokenXMint,
      tokenYMint: mints.tokenYMint,
      cumulativeFeesClaimedUsd: row.cumulative_fees_claimed_usd ?? 0,
      cumulativeRewardsClaimedUsd: row.cumulative_rewards_claimed_usd ?? 0,
      sweepFeeUsd: row.sweep_fee_usd ?? 0,
      enterMetadata: row.enter_metadata,
      exitMetadata: row.exit_metadata,
      grossWithdrawnUsd: row.gross_withdrawn_usd,
      withdrawnUsd: row.withdrawn_usd,
      modeledCostsUsd: row.modeled_costs_usd,
      exitSolPriceUsd: row.exit_sol_price_usd,
      emptyReap: row.empty_reap === 1,
      provenanceKind: row.exit_kind ?? row.enter_kind,
      repaired: row.repaired_flag === 1,
    };
  });
}

function candidateSignatures(candidate: RepairCandidate): string[] {
  const enter = parseEnterMetadata(candidate.enterMetadata);
  const exit = parseExitMetadata(candidate.exitMetadata);
  if (enter === null || exit === null) return [];
  return cleanSignatures([
    ...entrySignaturesOf(enter),
    ...exitSignaturesOf(exit),
    ...enter.prepReceipts.map((receipt) => receipt.txSignature),
  ]);
}

// ─── Pricing helpers ─────────────────────────────────────────────────────────

function atomicToUnits(amountAtomic: bigint, decimals: number): number | null {
  const value = Number(amountAtomic) / 10 ** decimals;
  return Number.isFinite(value) ? value : null;
}

async function priceTokenLegUsd(
  chain: ChainLedgerRepairChain,
  poolAddress: string,
  mint: string,
  amountAtomic: bigint,
  decimals: number,
  timestampMs: number,
): Promise<number | null> {
  const units = atomicToUnits(amountAtomic, decimals);
  if (units === null) return null;
  if (units === 0) return 0;
  const price = await chain.getPriceUsd(mint, timestampMs, poolAddress);
  if (price === null || !Number.isFinite(price) || price <= 0) return null;
  return units * price;
}

async function solPriceAt(
  chain: ChainLedgerRepairChain,
  poolAddress: string,
  timestampMs: number,
  storedPriceUsd: number | null,
): Promise<number | null> {
  const booked = await chain.getPriceUsd(SOL_MINT, timestampMs, poolAddress);
  if (booked !== null && Number.isFinite(booked) && booked > 0) return booked;
  return finiteOrNull(storedPriceUsd);
}

function skip(positionId: string, reason: string): PlanAttempt {
  return { ok: false, positionId, reason };
}

function completeDelta(
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
  signature: string,
): WalletTransactionDelta | null {
  const delta = deltas.get(signature);
  if (delta === undefined || !delta.complete || !(delta.timestampMs > 0)) return null;
  return delta;
}

function entryDepositLegValid(
  legMint: string | null,
  legAmountUsd: number | null,
  entryDelta: WalletTransactionDelta,
): boolean {
  const amountUsd = legAmountUsd ?? 0;
  if (!(amountUsd > 0)) return true;
  if (legMint === null || legMint.length === 0) return false;
  if (legMint === SOL_MINT) return true;
  const tokenDelta = entryDelta.tokenDeltas.find((delta) => delta.mint === legMint);
  return tokenDelta !== undefined && tokenDelta.amountAtomic < 0n;
}

function finiteNonNegative(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 ? value : null;
}

function prepReceiptSlippageUsd(receipt: PrepReceiptView): number | null {
  if (receipt.inputAmountAtomic > 0n && receipt.acquiredAmountAtomic === 0n) return null;
  if (receipt.inputUsd === null || receipt.acquiredUsd === null) return null;
  return Math.max(0, receipt.inputUsd - receipt.acquiredUsd);
}

// oxlint-disable-next-line complexity -- fail-closed guard chain: every missing leg must skip, splitting further would scatter the evidence checks.
function prepReceiptFeeUsd(
  receipt: PrepReceiptView,
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
  entrySolPriceUsd: number | null,
): number | null {
  if (receipt.feeUsd !== null) {
    return receipt.feeUsd >= 0 && Number.isFinite(receipt.feeUsd) ? receipt.feeUsd : null;
  }
  const delta = deltas.get(receipt.txSignature);
  if (delta === undefined || !delta.complete) return null;
  let solPriceUsd = entrySolPriceUsd;
  if (
    receipt.inputMint === SOL_MINT &&
    receipt.inputAmountAtomic > 0n &&
    receipt.inputUsd !== null &&
    receipt.inputUsd > 0
  ) {
    solPriceUsd = receipt.inputUsd / (Number(receipt.inputAmountAtomic) / 1e9);
  }
  if (solPriceUsd === null || !(solPriceUsd > 0)) return null;
  const feeUsd = (Number(delta.feeLamports) / 1e9) * solPriceUsd;
  return Number.isFinite(feeUsd) && feeUsd >= 0 ? feeUsd : null;
}

function derivePrepCostUsd(
  enter: EnterMetadataView,
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
  entrySolPriceUsd: number | null,
): number | null {
  let totalUsd = 0;
  for (const receipt of enter.prepReceipts) {
    const slippageUsd = prepReceiptSlippageUsd(receipt);
    const feeUsd = prepReceiptFeeUsd(receipt, deltas, entrySolPriceUsd);
    if (slippageUsd === null || feeUsd === null) return null;
    totalUsd += slippageUsd + feeUsd;
  }
  return Number.isFinite(totalUsd) ? totalUsd : null;
}

// ─── Plan derivation ─────────────────────────────────────────────────────────

function solDepositLegUsd(candidate: RepairCandidate): number | null {
  if (candidate.tokenXMint === SOL_MINT) return finiteNonNegative(candidate.entryAmountXUsd);
  if (candidate.tokenYMint === SOL_MINT) return finiteNonNegative(candidate.entryAmountYUsd);
  return 0;
}

// oxlint-disable-next-line complexity -- fail-closed guard chain: every missing leg must skip, splitting further would scatter the evidence checks.
function planStoredDeposit(
  candidate: RepairCandidate,
  enter: EnterMetadataView,
  entryDelta: WalletTransactionDelta,
  entrySolPriceUsd: number | null,
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
): number | null {
  if (hasMeasuredEntryOverhead(candidate.entryOverheadUsd)) {
    return candidate.entryOverheadUsd;
  }
  if (entrySolPriceUsd === null || entryDelta.nativeDeltaLamports >= 0n) return null;
  const legsValid =
    entryDepositLegValid(candidate.tokenXMint, candidate.entryAmountXUsd, entryDelta) &&
    entryDepositLegValid(candidate.tokenYMint, candidate.entryAmountYUsd, entryDelta);
  if (!legsValid) return null;
  const solDepositUsd = solDepositLegUsd(candidate);
  if (solDepositUsd === null) return null;
  const nativeSpendUsd = (Number(-entryDelta.nativeDeltaLamports) / 1e9) * entrySolPriceUsd;
  const adapterOverheadUsd = nativeSpendUsd - solDepositUsd;
  if (!Number.isFinite(adapterOverheadUsd) || !(adapterOverheadUsd > 0)) return null;
  const prepCostUsd = derivePrepCostUsd(enter, deltas, entrySolPriceUsd);
  if (prepCostUsd === null) return null;
  const overheadUsd = adapterOverheadUsd + prepCostUsd;
  return Number.isFinite(overheadUsd) && overheadUsd > 0 ? overheadUsd : null;
}

interface EntryExitDeltas {
  readonly entryDelta: WalletTransactionDelta;
  readonly exitDeltas: readonly WalletTransactionDelta[];
  readonly exitTimestampMs: number;
}

type StagedAttempt<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

function resolveEntryExitDeltas(
  enter: EnterMetadataView,
  exit: ExitMetadataView,
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
): StagedAttempt<EntryExitDeltas> {
  const entrySigs = entrySignaturesOf(enter);
  if (entrySigs.length !== 1) {
    return {
      ok: false,
      reason:
        entrySigs.length === 0
          ? "ENTER tx signature missing"
          : "multiple ENTER signatures ambiguous",
    };
  }
  const entryDelta = completeDelta(deltas, entrySigs[0]!);
  if (entryDelta === null) return { ok: false, reason: "entry transaction evidence unavailable" };
  const exitSigs = exitSignaturesOf(exit);
  if (exitSigs.length === 0) return { ok: false, reason: "EXIT tx signature missing" };
  const exitDeltas: WalletTransactionDelta[] = [];
  for (const signature of exitSigs) {
    const delta = completeDelta(deltas, signature);
    if (delta === null) return { ok: false, reason: "exit transaction evidence unavailable" };
    exitDeltas.push(delta);
  }
  return {
    ok: true,
    value: {
      entryDelta,
      exitDeltas,
      exitTimestampMs: Math.max(...exitDeltas.map((delta) => delta.timestampMs)),
    },
  };
}

interface DepositBasis {
  readonly depositedUsd: number;
  readonly entryOverheadUsd: number;
  readonly source: ChainLedgerRepairPlan["source"];
}

// oxlint-disable-next-line complexity -- fail-closed guard chain: every missing leg must skip, splitting further would scatter the evidence checks.
async function reconstructBackfillDeposit(
  candidate: RepairCandidate,
  entryDelta: WalletTransactionDelta,
  entrySolPriceUsd: number | null,
  poolMints: ReadonlySet<string>,
  hasSolLeg: boolean,
  chain: ChainLedgerRepairChain,
): Promise<StagedAttempt<DepositBasis>> {
  if (entryDelta.nativeDeltaLamports >= 0n || entrySolPriceUsd === null) {
    return { ok: false, reason: "entry native spend cannot be priced" };
  }
  let solTokenLegUsd: number | null = null;
  let depositUsd = 0;
  for (const token of entryDelta.tokenDeltas) {
    if (!poolMints.has(token.mint) || token.amountAtomic >= 0n) {
      return {
        ok: false,
        reason: "entry tx has a non-pool or positive token delta (bundled swap?)",
      };
    }
    const legUsd = await priceTokenLegUsd(
      chain,
      candidate.poolAddress,
      token.mint,
      -token.amountAtomic,
      token.decimals,
      entryDelta.timestampMs,
    );
    if (legUsd === null) {
      return { ok: false, reason: `no event-time price for entry leg ${token.mint}` };
    }
    depositUsd += legUsd;
    if (token.mint === SOL_MINT) solTokenLegUsd = legUsd;
  }
  if (hasSolLeg && solTokenLegUsd === null) {
    return { ok: false, reason: "native SOL deposit leg cannot be separated from entry overhead" };
  }
  if (candidate.cumulativeFeesClaimedUsd !== 0 || candidate.cumulativeRewardsClaimedUsd !== 0) {
    return { ok: false, reason: "stored fees/rewards without claim evidence" };
  }
  const nativeSpendUsd = (Number(-entryDelta.nativeDeltaLamports) / 1e9) * entrySolPriceUsd;
  const overheadUsd = nativeSpendUsd - (solTokenLegUsd ?? 0);
  if (!Number.isFinite(overheadUsd) || !(overheadUsd > 0) || !(depositUsd > 0)) {
    return { ok: false, reason: "reconstructed deposit/overhead is non-positive" };
  }
  return {
    ok: true,
    value: {
      depositedUsd: depositUsd,
      entryOverheadUsd: overheadUsd,
      source: "reconstructed-deposit",
    },
  };
}

async function resolveDepositBasis(
  candidate: RepairCandidate,
  enter: EnterMetadataView,
  entryDelta: WalletTransactionDelta,
  entrySolPriceUsd: number | null,
  poolMints: ReadonlySet<string>,
  hasSolLeg: boolean,
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
  chain: ChainLedgerRepairChain,
): Promise<StagedAttempt<DepositBasis>> {
  const storedDeposit =
    candidate.depositedUsd != null &&
    Number.isFinite(candidate.depositedUsd) &&
    candidate.depositedUsd > 0;
  const isBackfill = candidate.provenanceKind === "tx_history_backfill";
  if (!storedDeposit && !isBackfill && candidate.depositedUsd !== 0) {
    return { ok: false, reason: "no stored deposit and no backfill provenance" };
  }
  if (isBackfill && enter.claimSignatures.length > 0) {
    return { ok: false, reason: "interim claim signatures present — fees unattributable" };
  }
  if (storedDeposit) {
    const overheadUsd = planStoredDeposit(candidate, enter, entryDelta, entrySolPriceUsd, deltas);
    if (overheadUsd === null) {
      return { ok: false, reason: "entry overhead cannot be reconstructed from evidence" };
    }
    return {
      ok: true,
      value: {
        depositedUsd: candidate.depositedUsd!,
        entryOverheadUsd: overheadUsd,
        source: "stored-deposit",
      },
    };
  }
  return reconstructBackfillDeposit(
    candidate,
    entryDelta,
    entrySolPriceUsd,
    poolMints,
    hasSolLeg,
    chain,
  );
}

async function resolveGrossFromExitDeltas(
  candidate: RepairCandidate,
  exitDeltas: readonly WalletTransactionDelta[],
  exitTimestampMs: number,
  exitSolPriceUsd: number | null,
  poolMints: ReadonlySet<string>,
  chain: ChainLedgerRepairChain,
): Promise<StagedAttempt<number>> {
  let gross = 0;
  for (const delta of exitDeltas) {
    for (const token of delta.tokenDeltas) {
      if (!poolMints.has(token.mint) || token.amountAtomic < 0n) {
        return {
          ok: false,
          reason: "exit tx has a non-pool or negative token delta (bundled swap?)",
        };
      }
      const legUsd = await priceTokenLegUsd(
        chain,
        candidate.poolAddress,
        token.mint,
        token.amountAtomic,
        token.decimals,
        delta.timestampMs,
      );
      if (legUsd === null) {
        return { ok: false, reason: `no event-time price for exit leg ${token.mint}` };
      }
      gross += legUsd;
    }
    if (delta.nativeDeltaLamports !== 0n) {
      const solPrice = await solPriceAt(
        chain,
        candidate.poolAddress,
        delta.timestampMs,
        delta.timestampMs === exitTimestampMs ? exitSolPriceUsd : null,
      );
      if (solPrice === null) return { ok: false, reason: "no event-time SOL price for exit delta" };
      gross += (Number(delta.nativeDeltaLamports) / 1e9) * solPrice;
    }
  }
  return { ok: true, value: gross };
}

async function resolveGrossWithdrawal(
  candidate: RepairCandidate,
  exit: ExitMetadataView,
  staged: EntryExitDeltas,
  exitSolPriceUsd: number | null,
  poolMints: ReadonlySet<string>,
  chain: ChainLedgerRepairChain,
): Promise<StagedAttempt<number>> {
  // Gross withdrawal: stored EXIT provenance first, else exit-delta value.
  let grossWithdrawnUsd = exit.grossWithdrawnUsd;
  if (grossWithdrawnUsd === null && hasMeasuredEntryOverhead(candidate.entryOverheadUsd)) {
    const storedWithdrawn = finiteOrNull(candidate.withdrawnUsd);
    if (storedWithdrawn !== null && candidate.entryOverheadUsd !== null) {
      grossWithdrawnUsd = storedWithdrawn + candidate.entryOverheadUsd;
    }
  }
  if (grossWithdrawnUsd !== null) return { ok: true, value: grossWithdrawnUsd };
  return resolveGrossFromExitDeltas(
    candidate,
    staged.exitDeltas,
    staged.exitTimestampMs,
    exitSolPriceUsd,
    poolMints,
    chain,
  );
}

// oxlint-disable-next-line complexity -- fail-closed guard chain: every missing leg must skip, splitting further would scatter the evidence checks.
async function planCandidate(
  candidate: RepairCandidate,
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
  chain: ChainLedgerRepairChain,
): Promise<PlanAttempt> {
  const positionId = candidate.positionId;
  const enter = parseEnterMetadata(candidate.enterMetadata);
  const exit = parseExitMetadata(candidate.exitMetadata);
  if (enter === null || exit === null) return skip(positionId, "ENTER/EXIT metadata unavailable");
  if (candidate.tokenXMint === null || candidate.tokenYMint === null) {
    return skip(positionId, "pool token mints unknown");
  }
  const poolMints = new Set([candidate.tokenXMint, candidate.tokenYMint, SOL_MINT]);
  const hasSolLeg = candidate.tokenXMint === SOL_MINT || candidate.tokenYMint === SOL_MINT;

  const stagedAttempt = resolveEntryExitDeltas(enter, exit, deltas);
  if (!stagedAttempt.ok) return skip(positionId, stagedAttempt.reason);
  const staged = stagedAttempt.value;

  const entrySolPriceUsd = await solPriceAt(
    chain,
    candidate.poolAddress,
    staged.entryDelta.timestampMs,
    candidate.entrySolPriceUsd,
  );
  const exitSolPriceUsd = await solPriceAt(
    chain,
    candidate.poolAddress,
    staged.exitTimestampMs,
    exit.exitSolPriceUsd ?? candidate.exitSolPriceUsd,
  );

  const basisAttempt = await resolveDepositBasis(
    candidate,
    enter,
    staged.entryDelta,
    entrySolPriceUsd,
    poolMints,
    hasSolLeg,
    deltas,
    chain,
  );
  if (!basisAttempt.ok) return skip(positionId, basisAttempt.reason);
  const basis = basisAttempt.value;

  const grossAttempt = await resolveGrossWithdrawal(
    candidate,
    exit,
    staged,
    exitSolPriceUsd,
    poolMints,
    chain,
  );
  if (!grossAttempt.ok) return skip(positionId, grossAttempt.reason);
  const grossWithdrawnUsd = grossAttempt.value;
  if (!Number.isFinite(grossWithdrawnUsd)) {
    return skip(positionId, "gross withdrawal unavailable");
  }

  const withdrawnUsd = grossWithdrawnUsd - basis.entryOverheadUsd;
  if (!Number.isFinite(withdrawnUsd) || withdrawnUsd < 0) {
    return skip(positionId, "gross withdrawal below reconstructed entry overhead");
  }
  const modeledCostsUsd = exit.modeledCostsUsd ?? candidate.modeledCostsUsd ?? 0;
  if (!Number.isFinite(modeledCostsUsd) || modeledCostsUsd < 0) {
    return skip(positionId, "modeled close costs invalid");
  }
  const priorFeesUsd = Math.max(0, candidate.cumulativeFeesClaimedUsd - candidate.sweepFeeUsd);
  const proceedsUsd =
    withdrawnUsd + priorFeesUsd + candidate.cumulativeRewardsClaimedUsd - modeledCostsUsd;
  const realizedPnlUsd = proceedsUsd - basis.depositedUsd;
  if (!Number.isFinite(realizedPnlUsd)) return skip(positionId, "realized identity not finite");
  const realizedPnlSol = computeRealizedPnlSol({
    proceedsUsd,
    basisUsd: basis.depositedUsd,
    entrySolPriceUsd,
    exitSolPriceUsd,
  });
  return {
    ok: true,
    plan: {
      positionId,
      depositedUsd: basis.depositedUsd,
      entryOverheadUsd: basis.entryOverheadUsd,
      grossWithdrawnUsd,
      withdrawnUsd,
      modeledCostsUsd,
      realizedPnlUsd,
      realizedPnlSol,
      entrySolPriceUsd,
      exitSolPriceUsd,
      source: basis.source,
    },
  };
}

// ─── Apply ───────────────────────────────────────────────────────────────────

function applyRepairPlans(db: Database, plans: readonly ChainLedgerRepairPlan[]): number {
  if (plans.length === 0) return 0;
  const hasSolColumn = tableHasColumn(db, "positions", "realized_pnl_sol");
  const hasEntrySolColumn = tableHasColumn(db, "positions", "entry_sol_price_usd");
  const solAssignment = hasSolColumn ? ", realized_pnl_sol = ?" : "";
  const entrySolAssignment = "entry_sol_price_usd = COALESCE(entry_sol_price_usd, ?)";
  const updatePosition = db.query(
    hasEntrySolColumn
      ? `UPDATE positions
            SET deposited_usd = ?, entry_overhead_usd = ?,
                realized_pnl_usd = ?${solAssignment}, ${entrySolAssignment}
          WHERE position_id = ? AND realized_pnl_usd IS NULL AND closed_at IS NOT NULL`
      : `UPDATE positions
            SET deposited_usd = ?, entry_overhead_usd = ?,
                realized_pnl_usd = ?${solAssignment}
          WHERE position_id = ? AND realized_pnl_usd IS NULL AND closed_at IS NOT NULL`,
  );
  const updateExit = db.query(
    `UPDATE position_events
        SET value_usd = ?,
            metadata = json_set(
              COALESCE(metadata, '{}'),
              '$.entryOverheadUsd', ?,
              '$.withdrawnUsd', ?,
              '$.grossWithdrawnUsd', ?,
              '$.modeledCostsUsd', ?,
              '$.realizedPnlUsd', ?,
              '$.exitSolPriceUsd', ?,
              '$.pricing', 'chainLedgerRepaired',
              '$.chainLedgerRepaired', 1,
              '$.chainLedgerRepair', json(?)
            )
      WHERE position_id = ? AND event = 'EXIT'`,
  );
  let applied = 0;
  db.transaction(() => {
    for (const plan of plans) {
      const provenance = JSON.stringify({
        source: plan.source,
        depositedUsd: plan.depositedUsd,
        entrySolPriceUsd: plan.entrySolPriceUsd,
        exitSolPriceUsd: plan.exitSolPriceUsd,
      });
      let result;
      if (hasEntrySolColumn && hasSolColumn) {
        result = updatePosition.run(
          plan.depositedUsd,
          plan.entryOverheadUsd,
          plan.realizedPnlUsd,
          plan.realizedPnlSol,
          plan.entrySolPriceUsd,
          plan.positionId,
        );
      } else if (hasEntrySolColumn) {
        result = updatePosition.run(
          plan.depositedUsd,
          plan.entryOverheadUsd,
          plan.realizedPnlUsd,
          plan.entrySolPriceUsd,
          plan.positionId,
        );
      } else if (hasSolColumn) {
        result = updatePosition.run(
          plan.depositedUsd,
          plan.entryOverheadUsd,
          plan.realizedPnlUsd,
          plan.realizedPnlSol,
          plan.positionId,
        );
      } else {
        result = updatePosition.run(
          plan.depositedUsd,
          plan.entryOverheadUsd,
          plan.realizedPnlUsd,
          plan.positionId,
        );
      }
      if (result.changes === 0) continue;
      applied += 1;
      updateExit.run(
        plan.withdrawnUsd,
        plan.entryOverheadUsd,
        plan.withdrawnUsd,
        plan.grossWithdrawnUsd,
        plan.modeledCostsUsd,
        plan.realizedPnlUsd,
        plan.exitSolPriceUsd,
        provenance,
        plan.positionId,
      );
    }
  })();
  return applied;
}

/**
 * Reconstruct missing realized PnL on unpriced live closed rows from chain
 * evidence + event-time prices. `apply=false` previews plans, writing
 * nothing. Empty reaps are reported as quarantined, never attempted.
 */
export async function repairChainLedgerFromEvidence(input: {
  readonly db: Database;
  readonly chain: ChainLedgerRepairChain;
  readonly apply: boolean;
}): Promise<ChainLedgerRepairReport> {
  const rows = readRepairCandidates(input.db);
  const byReason = emptyQuarantineByReason();
  const quarantinedIds: string[] = [];
  const candidates: RepairCandidate[] = [];
  for (const row of rows) {
    const classification = classifyLedgerRow({
      depositedUsd: row.depositedUsd,
      realizedPnlUsd: null,
      provenanceKind: row.provenanceKind,
      emptyReap: row.emptyReap,
      repaired: row.repaired,
    });
    if (row.emptyReap || classification.quarantineReason === "empty_reap") {
      byReason.empty_reap += 1;
      quarantinedIds.push(row.positionId);
    } else {
      candidates.push(row);
    }
  }
  const quarantined: LedgerQuarantineSummary = {
    count: quarantinedIds.length,
    byReason,
    positionIds: quarantinedIds,
    entries: quarantinedIds.map((positionId) => ({ positionId, reason: "empty_reap" as const })),
  };
  if (candidates.length === 0) {
    return { candidates: 0, repairable: 0, applied: 0, skipped: [], plans: [], quarantined };
  }
  const signatures = [...new Set(candidates.flatMap(candidateSignatures))];
  const deltas =
    signatures.length > 0
      ? await input.chain.fetchWalletDeltas(signatures)
      : new Map<string, WalletTransactionDelta>();
  const plans: ChainLedgerRepairPlan[] = [];
  const skipped: Array<{ positionId: string; reason: string }> = [];
  for (const candidate of candidates) {
    const attempt = await planCandidate(candidate, deltas, input.chain);
    if (attempt.ok) plans.push(attempt.plan);
    else skipped.push({ positionId: attempt.positionId, reason: attempt.reason });
  }
  const applied = input.apply ? applyRepairPlans(input.db, plans) : 0;
  return {
    candidates: candidates.length,
    repairable: plans.length,
    applied,
    skipped,
    plans,
    quarantined,
  };
}
