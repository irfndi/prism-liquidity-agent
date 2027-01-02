// Frozen oracle for the `bin-array-rent` Blood kernel family
// (`native/blood/bin_array_rent_kernels.blood`).
//
// Integer twin of `engine/entry-bin-array-rent.ts`: one current-layout DLMM
// bin-array account reserves 71,437,440 lamports (0.07143744 SOL) of rent that
// is never refunded on close, and the ENTER aborts iff the gate is enabled and
// the confirmed new-array count is positive.
//
// Every fixture row is recomputed on each parity run, so a stale table fails
// the gate instead of passing.

/** Rent-exempt reserve for one current-layout DLMM bin-array account. */
export const DLMM_BIN_ARRAY_RENT_LAMPORTS = 71_437_440;

export interface BinArrayRentFixtureRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly new_bin_array_count: number;
  readonly expected_abort: boolean;
  readonly expected_rent_lamports: number;
}

export interface BinArrayRentExpected {
  readonly abort: boolean;
  readonly rentLamports: number;
}

/** Mirrors `newBinArrayRentDecision`: a malformed count reads as zero. */
export function expectedOfRow(row: {
  readonly enabled: boolean;
  readonly new_bin_array_count: number;
}): BinArrayRentExpected {
  const count =
    Number.isSafeInteger(row.new_bin_array_count) && row.new_bin_array_count > 0
      ? row.new_bin_array_count
      : 0;
  return {
    abort: row.enabled && count > 0,
    rentLamports: count * DLMM_BIN_ARRAY_RENT_LAMPORTS,
  };
}
