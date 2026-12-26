/**
 * Overhead repair: reconstruct a missing live entry overhead from on-chain
 * evidence and recompute the closed row's realized PnL.
 *
 * Field shape (Dec 2026): rows closed with `entry_overhead_usd` NULL booked
 * realized PnL NULL (rentUnresolved). The raw ENTER metadata still carries the
 * entry transaction signature and prep receipts, so the overhead can be
 * re-derived from the confirmed entry transaction:
 *  - adapter overhead = native SOL spent on the entry tx minus the SOL deposit
 *    leg (priced at the stored entry SOL price); non-SOL token legs cancel
 *    against the deposited position value;
 *  - prep cost = receipt slippage (inputUsd − acquiredUsd) + the prep tx fee
 *    from the confirmed transaction when the receipt stored `feeUsd: null`.
 * Once the overhead is measured, realized PnL re-derives from the EXIT event's
 * gross withdrawal + lifetime fees/rewards − deposit − modeled costs.
 *
 * Fail-closed: any missing/ambiguous leg leaves the row untouched (never a
 * fabricated overhead or realized figure).
 */

import type { Database } from "bun:sqlite";
import * as Schema from "effect/Schema";
import { SOL_MINT } from "./constants.js";
import {
  computeWalletTransactionDelta,
  type EnhancedTransaction,
  type WalletTransactionDelta,
} from "./helius-transactions.js";
import { RENT_BASIS_EPOCH_MS } from "./pnl-audit.js";
import { computeRealizedPnlSol, hasMeasuredEntryOverhead } from "./pnl.js";

interface OverheadRepairCandidate {
  readonly positionId: string;
  readonly closedAt: number | null;
  readonly positionPubKey: string | null;
  readonly depositedUsd: number | null;
  readonly realizedPnlUsd: number | null;
  readonly entryOverheadUsd: number | null;
  readonly entryAmountXUsd: number | null;
  readonly entryAmountYUsd: number | null;
  readonly entrySolPriceUsd: number | null;
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
  readonly enterMetadata: string | null;
  readonly exitMetadata: string | null;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly cumulativeFeesClaimedSol: number | null;
  readonly cumulativeRewardsClaimedSol: number | null;
  readonly sweepFeeUsd: number;
  readonly sweptRewardUsd: number;
  readonly sweepFeesSol: number | null;
  readonly sweepRewardSol: number | null;
  readonly modeledCostsUsd: number | null;
  readonly grossWithdrawnUsd: number | null;
  readonly withdrawnUsd: number | null;
}

interface OverheadRepairPlan {
  readonly positionId: string;
  readonly entryOverheadUsd: number;
  readonly realizedPnlUsd: number;
  readonly realizedPnlSol: number | null;
  readonly withdrawnUsd: number;
}

export type OverheadRepairAttempt =
  | { readonly ok: true; readonly plan: OverheadRepairPlan }
  | { readonly ok: false; readonly positionId: string; readonly reason: string };

export interface OverheadRepairReport {
  readonly candidates: number;
  readonly repairable: number;
  readonly applied: number;
  readonly skipped: ReadonlyArray<{ readonly positionId: string; readonly reason: string }>;
  readonly plans: ReadonlyArray<OverheadRepairPlan>;
}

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
  readonly txSignature: string | null;
  readonly prepReceipts: ReadonlyArray<PrepReceiptView>;
}

const NullableNumberSchema = Schema.Union([Schema.Number, Schema.Null]);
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
  txSignature: Schema.optional(Schema.Union([Schema.String, Schema.Null])),
  prepReceipts: Schema.optional(Schema.Array(PrepReceiptSchema)),
});
const EnterMetadataJson = Schema.fromJsonString(EnterMetadataSchema);
const ExitMetadataSchema = Schema.Struct({
  exitSolPriceUsd: Schema.optional(NullableNumberSchema),
});
const ExitMetadataJson = Schema.fromJsonString(ExitMetadataSchema);

function parseAtomicString(raw: string): bigint | null {
  if (raw.trim().length === 0) return null;
  try {
    return BigInt(raw.trim());
  } catch {
    return null;
  }
}

function optionalNullableNumber(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

type ParsedPrepReceipt = Schema.Schema.Type<typeof PrepReceiptSchema>;

function toPrepReceiptView(receipt: ParsedPrepReceipt): PrepReceiptView | null {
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
    inputUsd: optionalNullableNumber(receipt.inputUsd),
    acquiredUsd: optionalNullableNumber(receipt.acquiredUsd),
    feeUsd: optionalNullableNumber(receipt.feeUsd),
  };
}

/** Parse the ENTER metadata fields the repair needs; null when malformed. */
function parseEnterMetadata(raw: string | null | undefined): EnterMetadataView | null {
  if (raw == null || raw.length === 0) return null;
  let parsed: Schema.Schema.Type<typeof EnterMetadataSchema>;
  try {
    parsed = Schema.decodeUnknownSync(EnterMetadataJson)(raw);
  } catch {
    return null;
  }
  const receipts: PrepReceiptView[] = [];
  for (const rawReceipt of parsed.prepReceipts ?? []) {
    const receipt = toPrepReceiptView(rawReceipt);
    if (receipt === null) return null;
    receipts.push(receipt);
  }
  const txSignature =
    parsed.txSignature != null && parsed.txSignature.length > 0 ? parsed.txSignature : null;
  return { txSignature, prepReceipts: receipts };
}

function parseExitSolPriceUsd(raw: string | null): number | null {
  if (raw === null || raw.length === 0) return null;
  try {
    const parsed = Schema.decodeUnknownSync(ExitMetadataJson)(raw);
    return optionalNullableNumber(parsed.exitSolPriceUsd);
  } catch {
    return null;
  }
}

/** All transaction signatures needed to re-derive this candidate's overhead. */
function overheadRepairSignatures(candidate: OverheadRepairCandidate): string[] {
  const metadata = parseEnterMetadata(candidate.enterMetadata);
  if (metadata === null) return [];
  const signatures = new Set<string>();
  if (metadata.txSignature !== null) signatures.add(metadata.txSignature);
  for (const receipt of metadata.prepReceipts) signatures.add(receipt.txSignature);
  return [...signatures];
}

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
  readonly position_pubkey: string | null;
  readonly deposited_usd: number | null;
  readonly realized_pnl_usd: number | null;
  readonly entry_overhead_usd: number | null;
  readonly entry_amount_x_usd: number | null;
  readonly entry_amount_y_usd: number | null;
  readonly entry_sol_price_usd: number | null;
  readonly token_x_mint: string | null;
  readonly token_y_mint: string | null;
  readonly enter_metadata: string | null;
  readonly exit_metadata: string | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly cumulative_rewards_claimed_usd: number | null;
  readonly cumulative_fees_claimed_sol: number | null;
  readonly cumulative_rewards_claimed_sol: number | null;
  readonly sweep_fee_usd: number | null;
  readonly swept_reward_usd: number | null;
  readonly sweep_fees_sol: number | null;
  readonly sweep_reward_sol: number | null;
  readonly modeled_costs_usd: number | null;
  readonly gross_withdrawn_usd: number | null;
  readonly withdrawn_usd: number | null;
  readonly empty_reap: number | null;
}

export interface SnapshotMintPair {
  readonly tokenXMint: string;
  readonly tokenYMint: string;
}

export function readSnapshotMintPair(db: Database, poolAddress: string): SnapshotMintPair | null {
  if (
    !tableHasColumn(db, "pool_snapshots", "token_x_mint") ||
    !tableHasColumn(db, "pool_snapshots", "token_y_mint")
  ) {
    return null;
  }
  // SAFETY: the SELECT projects the two TEXT token mint columns; rows are validated below.
  const rows = db
    .query(
      `SELECT DISTINCT token_x_mint, token_y_mint
         FROM pool_snapshots
        WHERE pool_address = ?
          AND token_x_mint IS NOT NULL AND TRIM(token_x_mint) <> ''
          AND token_y_mint IS NOT NULL AND TRIM(token_y_mint) <> ''`,
    )
    .all(poolAddress) as Array<{ token_x_mint: string; token_y_mint: string }>;
  // Ambiguous/conflicting snapshot mints fail closed; a DLMM pool cannot have
  // two different token pairs.
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  return {
    tokenXMint: row.token_x_mint.trim(),
    tokenYMint: row.token_y_mint.trim(),
  };
}

interface ResolvedMintPair {
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
}

function normalizeMint(value: string | null): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function resolveCandidateMints(
  tokenXMint: string | null,
  tokenYMint: string | null,
  snapshotPair: SnapshotMintPair | null,
): ResolvedMintPair {
  const currentX = normalizeMint(tokenXMint);
  const currentY = normalizeMint(tokenYMint);
  if (currentX !== null && currentY !== null) {
    return { tokenXMint: currentX, tokenYMint: currentY };
  }
  if (snapshotPair === null) return { tokenXMint: currentX, tokenYMint: currentY };
  const xConsistent = currentX === null || currentX === snapshotPair.tokenXMint;
  const yConsistent = currentY === null || currentY === snapshotPair.tokenYMint;
  if (!xConsistent || !yConsistent) return { tokenXMint: currentX, tokenYMint: currentY };
  return {
    tokenXMint: currentX ?? snapshotPair.tokenXMint,
    tokenYMint: currentY ?? snapshotPair.tokenYMint,
  };
}

function toRepairCandidate(row: CandidateDbRow, mints: ResolvedMintPair): OverheadRepairCandidate {
  return {
    positionId: row.position_id,
    closedAt: row.closed_at,
    positionPubKey: row.position_pubkey,
    depositedUsd: row.deposited_usd,
    realizedPnlUsd: row.realized_pnl_usd,
    entryOverheadUsd: row.entry_overhead_usd,
    entryAmountXUsd: row.entry_amount_x_usd,
    entryAmountYUsd: row.entry_amount_y_usd,
    entrySolPriceUsd: row.entry_sol_price_usd,
    tokenXMint: mints.tokenXMint,
    tokenYMint: mints.tokenYMint,
    enterMetadata: row.enter_metadata,
    exitMetadata: row.exit_metadata,
    cumulativeFeesClaimedUsd: row.cumulative_fees_claimed_usd ?? 0,
    cumulativeRewardsClaimedUsd: row.cumulative_rewards_claimed_usd ?? 0,
    cumulativeFeesClaimedSol: row.cumulative_fees_claimed_sol,
    cumulativeRewardsClaimedSol: row.cumulative_rewards_claimed_sol,
    sweepFeeUsd: row.sweep_fee_usd ?? 0,
    sweptRewardUsd: row.swept_reward_usd ?? 0,
    sweepFeesSol: row.sweep_fees_sol,
    sweepRewardSol: row.sweep_reward_sol,
    modeledCostsUsd: row.modeled_costs_usd,
    grossWithdrawnUsd: row.gross_withdrawn_usd,
    withdrawnUsd: row.withdrawn_usd,
  };
}

/** Closed live rows on/after the rent epoch whose entry overhead is unmeasured. */
function readOverheadRepairCandidates(db: Database): OverheadRepairCandidate[] {
  const overheadExpr = positionColumnExpr(db, "entry_overhead_usd", "entry_overhead_usd");
  const feesExpr = positionColumnExpr(
    db,
    "cumulative_fees_claimed_usd",
    "cumulative_fees_claimed_usd",
  );
  const rewardsExpr = positionColumnExpr(
    db,
    "cumulative_rewards_claimed_usd",
    "cumulative_rewards_claimed_usd",
  );
  const feesSolExpr = positionColumnExpr(
    db,
    "cumulative_fees_claimed_sol",
    "cumulative_fees_claimed_sol",
  );
  const rewardsSolExpr = positionColumnExpr(
    db,
    "cumulative_rewards_claimed_sol",
    "cumulative_rewards_claimed_sol",
  );
  const eventFeesSolExpr = tableHasColumn(db, "position_events", "fees_sol")
    ? "e.fees_sol"
    : "NULL";
  const eventValueSolExpr = tableHasColumn(db, "position_events", "value_sol")
    ? "e.value_sol"
    : "NULL";
  // SAFETY: the SELECT projects the declared columns and matches CandidateDbRow.
  const rows = db
    .query(
      `SELECT p.position_id, p.pool_address, p.closed_at, p.position_pubkey, p.deposited_usd,
              p.realized_pnl_usd, ${overheadExpr},
              ${positionColumnExpr(db, "entry_amount_x_usd", "entry_amount_x_usd")},
              ${positionColumnExpr(db, "entry_amount_y_usd", "entry_amount_y_usd")},
              ${positionColumnExpr(db, "entry_sol_price_usd", "entry_sol_price_usd")},
              ${positionColumnExpr(db, "token_x_mint", "token_x_mint")},
              ${positionColumnExpr(db, "token_y_mint", "token_y_mint")},
              ${feesExpr}, ${rewardsExpr}, ${feesSolExpr}, ${rewardsSolExpr},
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
              (SELECT json_extract(e.metadata, '$.emptyReap') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at, e.id LIMIT 1) AS empty_reap,
              (SELECT COALESCE(SUM(e.fees_usd), 0) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep') AS sweep_fee_usd,
              (SELECT COALESCE(SUM(e.value_usd), 0) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep_reward') AS swept_reward_usd,
              (SELECT CASE WHEN COUNT(*) = 0 OR COUNT(*) = COUNT(${eventFeesSolExpr})
                             THEN COALESCE(SUM(${eventFeesSolExpr}), 0) ELSE NULL END
                 FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep') AS sweep_fees_sol,
              (SELECT CASE WHEN COUNT(*) = 0 OR COUNT(*) = COUNT(${eventValueSolExpr})
                             THEN COALESCE(SUM(${eventValueSolExpr}), 0) ELSE NULL END
                 FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep_reward') AS sweep_reward_sol
         FROM positions p
        WHERE p.closed_at IS NOT NULL AND p.closed_at >= ?
          AND p.position_pubkey IS NOT NULL AND p.deposited_usd > 0
        ORDER BY p.closed_at, p.position_id`,
    )
    .all(RENT_BASIS_EPOCH_MS) as CandidateDbRow[];
  const snapshotMintsByPool = new Map<string, SnapshotMintPair | null>();
  const snapshotMintsFor = (poolAddress: string): SnapshotMintPair | null => {
    if (snapshotMintsByPool.has(poolAddress)) {
      return snapshotMintsByPool.get(poolAddress) ?? null;
    }
    const pair = readSnapshotMintPair(db, poolAddress);
    snapshotMintsByPool.set(poolAddress, pair);
    return pair;
  };
  return (
    rows
      // Empty reaps proved nothing was withdrawn: non-economic quarantine, never overhead-repaired.
      .filter((row) => row.empty_reap !== 1 && !hasMeasuredEntryOverhead(row.entry_overhead_usd))
      .map((row) =>
        toRepairCandidate(
          row,
          resolveCandidateMints(
            row.token_x_mint,
            row.token_y_mint,
            snapshotMintsFor(row.pool_address),
          ),
        ),
      )
  );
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

function solDepositUsd(candidate: OverheadRepairCandidate): number | null {
  if (candidate.tokenXMint === SOL_MINT) return finiteNonNegative(candidate.entryAmountXUsd);
  if (candidate.tokenYMint === SOL_MINT) return finiteNonNegative(candidate.entryAmountYUsd);
  return 0;
}

/**
 * Adapter entry overhead from the confirmed entry transaction:
 * native SOL spent (rent + fee + wrap + SOL deposit leg) minus the SOL deposit
 * leg's USD value. Non-SOL deposit legs cancel against `entryAmount*Usd`.
 */
function deriveAdapterOverheadUsd(
  candidate: OverheadRepairCandidate,
  entryDelta: WalletTransactionDelta,
): number | null {
  const solPriceUsd = candidate.entrySolPriceUsd;
  if (!entryDelta.complete || solPriceUsd === null || !(solPriceUsd > 0)) return null;
  if (entryDelta.nativeDeltaLamports >= 0n) return null;
  const legsValid =
    entryDepositLegValid(candidate.tokenXMint, candidate.entryAmountXUsd, entryDelta) &&
    entryDepositLegValid(candidate.tokenYMint, candidate.entryAmountYUsd, entryDelta);
  if (!legsValid) return null;
  const solDeposit = solDepositUsd(candidate);
  if (solDeposit === null) return null;
  const nativeSpendUsd = (Number(-entryDelta.nativeDeltaLamports) / 1e9) * solPriceUsd;
  const overheadUsd = nativeSpendUsd - solDeposit;
  return Number.isFinite(overheadUsd) && overheadUsd > 0 ? overheadUsd : null;
}

function receiptSolPriceUsd(
  receipt: PrepReceiptView,
  fallbackSolPriceUsd: number | null,
): number | null {
  if (
    receipt.inputMint === SOL_MINT &&
    receipt.inputAmountAtomic > 0n &&
    receipt.inputUsd !== null &&
    receipt.inputUsd > 0
  ) {
    return receipt.inputUsd / (Number(receipt.inputAmountAtomic) / 1e9);
  }
  return fallbackSolPriceUsd;
}

function prepReceiptFeeUsd(
  receipt: PrepReceiptView,
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
  fallbackSolPriceUsd: number | null,
): number | null {
  if (receipt.feeUsd !== null) {
    return receipt.feeUsd >= 0 && Number.isFinite(receipt.feeUsd) ? receipt.feeUsd : null;
  }
  const delta = deltas.get(receipt.txSignature);
  if (delta === undefined) return null;
  const solPriceUsd = receiptSolPriceUsd(receipt, fallbackSolPriceUsd);
  if (solPriceUsd === null || !(solPriceUsd > 0)) return null;
  const feeUsd = (Number(delta.feeLamports) / 1e9) * solPriceUsd;
  return Number.isFinite(feeUsd) && feeUsd >= 0 ? feeUsd : null;
}

function prepReceiptSlippageUsd(receipt: PrepReceiptView): number | null {
  if (receipt.inputAmountAtomic > 0n && receipt.acquiredAmountAtomic === 0n) return null;
  if (receipt.inputUsd === null || receipt.acquiredUsd === null) return null;
  if (!Number.isFinite(receipt.inputUsd) || !Number.isFinite(receipt.acquiredUsd)) return null;
  return Math.max(0, receipt.inputUsd - receipt.acquiredUsd);
}

function derivePrepCostUsd(
  metadata: EnterMetadataView,
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
  fallbackSolPriceUsd: number | null,
): number | null {
  let totalUsd = 0;
  for (const receipt of metadata.prepReceipts) {
    const slippageUsd = prepReceiptSlippageUsd(receipt);
    if (slippageUsd === null) return null;
    const feeUsd = prepReceiptFeeUsd(receipt, deltas, fallbackSolPriceUsd);
    if (feeUsd === null) return null;
    totalUsd += slippageUsd + feeUsd;
  }
  return Number.isFinite(totalUsd) ? totalUsd : null;
}

function deriveRealizedSol(
  candidate: OverheadRepairCandidate,
  proceedsUsd: number,
  depositedUsd: number,
  entrySolPriceUsd: number | null,
  exitMetadata: string | null,
): number | null {
  const exitSolPriceUsd = parseExitSolPriceUsd(exitMetadata);
  if (exitSolPriceUsd === null || entrySolPriceUsd === null) return null;
  const priorFeesUsd = Math.max(0, candidate.cumulativeFeesClaimedUsd - candidate.sweepFeeUsd);
  const priorRewardsUsd = Math.max(
    0,
    candidate.cumulativeRewardsClaimedUsd - candidate.sweptRewardUsd,
  );
  const priorFeesSol =
    candidate.cumulativeFeesClaimedSol !== null && candidate.sweepFeesSol !== null
      ? Math.max(0, candidate.cumulativeFeesClaimedSol - candidate.sweepFeesSol)
      : null;
  const priorRewardsSol =
    candidate.cumulativeRewardsClaimedSol !== null && candidate.sweepRewardSol !== null
      ? Math.max(0, candidate.cumulativeRewardsClaimedSol - candidate.sweepRewardSol)
      : null;
  return computeRealizedPnlSol({
    proceedsUsd,
    basisUsd: depositedUsd,
    entrySolPriceUsd,
    exitSolPriceUsd,
    priorFeesUsd,
    priorRewardsUsd,
    priorFeesSol,
    priorRewardsSol,
  });
}

function deriveNetWithdrawnUsd(
  candidate: OverheadRepairCandidate,
  overheadUsd: number,
): number | null {
  const gross = candidate.grossWithdrawnUsd ?? candidate.withdrawnUsd;
  if (gross === null || !Number.isFinite(gross)) return null;
  const withdrawnUsd = gross - overheadUsd;
  return Number.isFinite(withdrawnUsd) && withdrawnUsd >= 0 ? withdrawnUsd : null;
}

function deriveProceedsUsd(
  candidate: OverheadRepairCandidate,
  withdrawnUsd: number,
): number | null {
  const priorFeesUsd = Math.max(0, candidate.cumulativeFeesClaimedUsd - candidate.sweepFeeUsd);
  const modeledCostsUsd = candidate.modeledCostsUsd ?? 0;
  const proceedsUsd =
    withdrawnUsd + priorFeesUsd + candidate.cumulativeRewardsClaimedUsd - modeledCostsUsd;
  return Number.isFinite(proceedsUsd) ? proceedsUsd : null;
}

function deriveRealizedForPlan(
  candidate: OverheadRepairCandidate,
  overheadUsd: number,
): { realizedPnlUsd: number; realizedPnlSol: number | null; withdrawnUsd: number } | null {
  const depositedUsd = candidate.depositedUsd;
  if (depositedUsd === null || !(depositedUsd > 0)) return null;
  const withdrawnUsd = deriveNetWithdrawnUsd(candidate, overheadUsd);
  if (withdrawnUsd === null) return null;
  const proceedsUsd = deriveProceedsUsd(candidate, withdrawnUsd);
  if (proceedsUsd === null) return null;
  const realizedPnlUsd = proceedsUsd - depositedUsd;
  if (!Number.isFinite(realizedPnlUsd)) return null;
  return {
    realizedPnlUsd,
    realizedPnlSol: deriveRealizedSol(
      candidate,
      proceedsUsd,
      depositedUsd,
      candidate.entrySolPriceUsd,
      candidate.exitMetadata,
    ),
    withdrawnUsd,
  };
}

function planOverheadRepair(
  candidate: OverheadRepairCandidate,
  deltas: ReadonlyMap<string, WalletTransactionDelta>,
): OverheadRepairAttempt {
  const metadata = parseEnterMetadata(candidate.enterMetadata);
  if (metadata === null) {
    return { ok: false, positionId: candidate.positionId, reason: "ENTER metadata unavailable" };
  }
  if (metadata.txSignature === null) {
    return { ok: false, positionId: candidate.positionId, reason: "ENTER tx signature missing" };
  }
  const entryDelta = deltas.get(metadata.txSignature);
  if (entryDelta === undefined) {
    return { ok: false, positionId: candidate.positionId, reason: "entry transaction not found" };
  }
  const adapterOverheadUsd = deriveAdapterOverheadUsd(candidate, entryDelta);
  if (adapterOverheadUsd === null) {
    return {
      ok: false,
      positionId: candidate.positionId,
      reason: "entry transaction cannot derive adapter overhead",
    };
  }
  const prepCostUsd = derivePrepCostUsd(metadata, deltas, candidate.entrySolPriceUsd);
  if (prepCostUsd === null) {
    return {
      ok: false,
      positionId: candidate.positionId,
      reason: "prep cost cannot be reconstructed from evidence",
    };
  }
  const entryOverheadUsd = adapterOverheadUsd + prepCostUsd;
  if (!Number.isFinite(entryOverheadUsd) || entryOverheadUsd <= 0) {
    return {
      ok: false,
      positionId: candidate.positionId,
      reason: "derived overhead is non-positive",
    };
  }
  const realized = deriveRealizedForPlan(candidate, entryOverheadUsd);
  if (realized === null) {
    return {
      ok: false,
      positionId: candidate.positionId,
      reason: "gross withdrawal/realized identity inputs unavailable",
    };
  }
  return {
    ok: true,
    plan: {
      positionId: candidate.positionId,
      entryOverheadUsd,
      realizedPnlUsd: realized.realizedPnlUsd,
      realizedPnlSol: realized.realizedPnlSol,
      withdrawnUsd: realized.withdrawnUsd,
    },
  };
}

/** Apply repair plans atomically; returns the number of positions updated. */
function applyOverheadRepairs(db: Database, plans: ReadonlyArray<OverheadRepairPlan>): number {
  if (plans.length === 0) return 0;
  const hasSolColumn = tableHasColumn(db, "positions", "realized_pnl_sol");
  const updatePosition = db.query(
    hasSolColumn
      ? `UPDATE positions
            SET entry_overhead_usd = ?, realized_pnl_usd = ?, realized_pnl_sol = ?
          WHERE position_id = ?`
      : `UPDATE positions
            SET entry_overhead_usd = ?, realized_pnl_usd = ?
          WHERE position_id = ?`,
  );
  const updateExit = db.query(
    `UPDATE position_events
        SET value_usd = ?,
            metadata = json_set(
              COALESCE(metadata, '{}'),
              '$.entryOverheadUsd', ?,
              '$.withdrawnUsd', ?,
              '$.realizedPnlUsd', ?,
              '$.pricing', 'overheadRepaired',
              '$.overheadRepaired', 1
            )
      WHERE position_id = ? AND event = 'EXIT'`,
  );
  db.transaction(() => {
    for (const plan of plans) {
      if (hasSolColumn) {
        updatePosition.run(
          plan.entryOverheadUsd,
          plan.realizedPnlUsd,
          plan.realizedPnlSol,
          plan.positionId,
        );
      } else {
        updatePosition.run(plan.entryOverheadUsd, plan.realizedPnlUsd, plan.positionId);
      }
      updateExit.run(
        plan.withdrawnUsd,
        plan.entryOverheadUsd,
        plan.withdrawnUsd,
        plan.realizedPnlUsd,
        plan.positionId,
      );
    }
  })();
  return plans.length;
}

interface OverheadRepairChain {
  fetchTransactions(signatures: readonly string[]): Promise<readonly EnhancedTransaction[]>;
  /**
   * Optional precomputed wallet deltas (keyless standard-RPC path). When
   * present it wins over `fetchTransactions`: the ledger-repair CLI fetches
   * deltas from `getTransaction` pre/post balances first and only falls
   * back to Helius enhanced for signatures the RPC path could not decode.
   */
  readonly fetchWalletDeltas?:
    | ((signatures: readonly string[]) => Promise<ReadonlyMap<string, WalletTransactionDelta>>)
    | undefined;
}

/**
 * Reconstruct missing overhead for closed rows from chain evidence.
 * `apply=false` previews the plans without writing anything.
 */
export async function repairClosedOverheadsFromChain(input: {
  readonly db: Database;
  readonly chain: OverheadRepairChain;
  readonly walletAddress: string;
  readonly apply: boolean;
}): Promise<OverheadRepairReport> {
  const candidates = readOverheadRepairCandidates(input.db);
  if (candidates.length === 0) {
    return { candidates: 0, repairable: 0, applied: 0, skipped: [], plans: [] };
  }
  const signatures = [...new Set(candidates.flatMap(overheadRepairSignatures))];
  const deltas = new Map<string, WalletTransactionDelta>();
  if (signatures.length > 0 && input.chain.fetchWalletDeltas !== undefined) {
    for (const [signature, delta] of await input.chain.fetchWalletDeltas(signatures)) {
      deltas.set(signature, delta);
    }
  } else if (signatures.length > 0) {
    const transactions = await input.chain.fetchTransactions(signatures);
    for (const transaction of transactions) {
      deltas.set(
        transaction.signature,
        computeWalletTransactionDelta(transaction, input.walletAddress),
      );
    }
  }
  const plans: OverheadRepairPlan[] = [];
  const skipped: Array<{ positionId: string; reason: string }> = [];
  for (const candidate of candidates) {
    const attempt = planOverheadRepair(candidate, deltas);
    if (attempt.ok) plans.push(attempt.plan);
    else skipped.push({ positionId: attempt.positionId, reason: attempt.reason });
  }
  const applied = input.apply ? applyOverheadRepairs(input.db, plans) : 0;
  return {
    candidates: candidates.length,
    repairable: plans.length,
    applied,
    skipped,
    plans,
  };
}
