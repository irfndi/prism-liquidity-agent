/**
 * Hard pre-entry new-bin-array rent abort (DLMM).
 *
 * A DLMM bin-array account is a POOL-level account: the entry that first
 * covers a 70-bin chunk initializes it and pays the rent-exempt reserve, but
 * the account belongs to the pool, not to the position, so closing the
 * position never refunds it. At the shipped rent schedule one new bin array
 * costs `DLMM_BIN_ARRAY_RENT_SOL` (0.07143744 SOL ≈ $4.10 at SOL $57), which
 * is an immediate −5.1% on an $80 ticket before any fee can be earned.
 *
 * This module is the pure decision surface:
 * - `binArrayIndicesForRange` maps a funded range to the bin-array indices the
 *   SDK's `initializePositionAndAddLiquidityByStrategy` would need.
 * - `finishBinArrayExistenceRead` folds a batched account read into "known" +
 *   the missing index list; an unreadable response is unknown (fail-open —
 *   only CONFIRMED new arrays may block an ENTER).
 * - `newBinArrayRentDecision` prices the non-refundable rent and decides the
 *   abort. EXIT never consults this module: exits/reclaims are sovereign.
 *
 * The integer predicate is mirrored in Lean (`new_bin_array_rent_lamports` /
 * `new_bin_array_rent_abort`) and the shadow-parity Blood family
 * `bin-array-rent` (`native/blood/bin_array_rent_kernels.blood`).
 */
/** Bins covered by one DLMM bin-array account (SDK `MAX_BIN_ARRAY_SIZE`). */
const DLMM_BIN_ARRAY_BINS_PER_ACCOUNT = 70;

/**
 * Rent-exempt reserve for one current-layout DLMM bin-array account in
 * lamports: `(128 + 10_136) * 6_960`. Kept integer-exact so the abort math and
 * its Lean/Blood twins never depend on float rounding.
 */
export const DLMM_BIN_ARRAY_RENT_LAMPORTS = 71_437_440;

/**
 * Defensive cap on the number of bin arrays one entry range may span. The
 * position width is already capped at 70 bins (at most 2 arrays); a wider
 * computed span means the input was malformed, so the read is treated as
 * unknown rather than issuing an unbounded RPC.
 */
const MAX_BIN_ARRAY_SPAN = 8;

/** Audit tag carried by the skip row, adapter error and warning memory. */
export const NEW_BIN_ARRAY_RENT_TAG = "[new-bin-array-rent]";

interface NewBinArrayRentInput {
  /** `ENTRY_ABORT_NEW_BIN_ARRAY_RENT` (default true). */
  readonly enabled: boolean;
  /** Confirmed count of missing (would-be-initialized) bin arrays. */
  readonly newBinArrayCount: number;
  /** Live SOL/USD price; null/unknown leaves the USD figure null (never fabricated). */
  readonly solPriceUsd?: number | null | undefined;
}

export interface NewBinArrayRentDecision {
  readonly enabled: boolean;
  readonly newBinArrayCount: number;
  /** True exactly when enabled and at least one confirmed new array. */
  readonly abort: boolean;
  readonly rentLamports: number;
  readonly rentSol: number;
  readonly rentUsd: number | null;
}

/** Non-negative integer or null (non-integers are not bin ids). */
function binIdOrNull(value: number): number | null {
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Bin-array indices the SDK's `getBinArrayIndexesCoverage` derives for
 * `[lowerBinId, upperBinId]` (70 bins per array, floor division for negative
 * bin ids). Null for a malformed/inverted range or an implausible span — the
 * caller treats null as unknown, never as "no new arrays".
 */
export function binArrayIndicesForRange(
  lowerBinId: number,
  upperBinId: number,
): readonly number[] | null {
  const lower = binIdOrNull(lowerBinId);
  const upper = binIdOrNull(upperBinId);
  if (lower === null || upper === null || lower > upper) return null;
  const first = Math.floor(lower / DLMM_BIN_ARRAY_BINS_PER_ACCOUNT);
  const last = Math.floor(upper / DLMM_BIN_ARRAY_BINS_PER_ACCOUNT);
  const span = last - first + 1;
  if (span < 1 || span > MAX_BIN_ARRAY_SPAN) return null;
  return Array.from({ length: span }, (_, offset) => first + offset);
}

export interface BinArrayExistenceRead {
  /** True only when every account's existence was read successfully. */
  readonly known: boolean;
  readonly indices: readonly number[];
  readonly missingIndices: readonly number[];
}

/**
 * Fold one batched account read into the missing-array verdict.
 *
 * `accounts[i]` is null when the PDA does not exist; `undefined` (or a length
 * mismatch) means the read did not answer for that account, so the verdict is
 * unknown and the caller must NOT abort — the rule is fail-closed on
 * CONFIRMED new arrays only.
 */
export function finishBinArrayExistenceRead(
  indices: readonly number[],
  accounts: ReadonlyArray<unknown>,
): BinArrayExistenceRead {
  if (accounts.length !== indices.length) return { known: false, indices, missingIndices: [] };
  const missingIndices: number[] = [];
  for (let index = 0; index < indices.length; index += 1) {
    const account = accounts[index];
    if (account === undefined) return { known: false, indices, missingIndices: [] };
    if (account === null) {
      const binArrayIndex = indices[index];
      if (binArrayIndex === undefined) return { known: false, indices, missingIndices: [] };
      missingIndices.push(binArrayIndex);
    }
  }
  return { known: true, indices, missingIndices };
}

/**
 * Price the non-refundable rent and decide the abort. A malformed count reads
 * as zero (never a fabricated abort); the abort itself is exact: enabled AND a
 * confirmed positive count.
 */
export function newBinArrayRentDecision(input: NewBinArrayRentInput): NewBinArrayRentDecision {
  const count =
    Number.isFinite(input.newBinArrayCount) && input.newBinArrayCount > 0
      ? Math.floor(input.newBinArrayCount)
      : 0;
  const rentLamports = count * DLMM_BIN_ARRAY_RENT_LAMPORTS;
  const rentSol = rentLamports / 1_000_000_000;
  const price = input.solPriceUsd;
  const rentUsd = price != null && Number.isFinite(price) && price > 0 ? rentSol * price : null;
  return {
    enabled: input.enabled,
    newBinArrayCount: count,
    abort: input.enabled && count > 0,
    rentLamports,
    rentSol,
    rentUsd,
  };
}

/**
 * The gate is ENTER-only by contract. EXIT, REBALANCE, HOLD, settlement and
 * rent reclaim never consult it — capital can always leave a position.
 */
export function newBinArrayRentGateApplies(action: string): boolean {
  return action === "ENTER";
}

/**
 * Audited skip reason. Names the exact count, the non-refundable SOL rent and
 * its USD value when a live price exists; never a fabricated USD figure.
 */
export function newBinArrayRentSkipReason(decision: NewBinArrayRentDecision): string {
  const accounts = decision.newBinArrayCount === 1 ? "account" : "accounts";
  const usd =
    decision.rentUsd === null ? " (USD unavailable)" : ` ≈ $${decision.rentUsd.toFixed(2)}`;
  return (
    `${NEW_BIN_ARRAY_RENT_TAG} ${decision.newBinArrayCount} new non-refundable DLMM bin-array ` +
    `${accounts} would be initialized (${decision.rentSol.toFixed(6)} SOL${usd} burned ` +
    `immediately; bin-array rent is never refunded on close) — ENTER aborted before signing`
  );
}
