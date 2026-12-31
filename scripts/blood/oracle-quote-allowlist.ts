// Shared oracle for the `quote-allowlist` Blood family
// (`native/blood/quote_allowlist_kernels.blood`).
//
// The integer verdict is the exact twin of `evaluateQuoteAllowlist` in
// `engine/quote-allowlist.ts`: the configured (resolved) allowlist is passed
// explicitly, an EMPTY allowlist disables the gate, and every other unknown
// fails closed.

/** `ALLOWED_QUOTE_MINTS=""`: the gate is off, legacy profiles stay admitted. */
export const QUOTE_ALLOWLIST_CODE_DISABLED = 0;
export const QUOTE_ALLOWLIST_CODE_ALLOWLISTED = 1;
export const QUOTE_ALLOWLIST_CODE_NOT_ALLOWLISTED = 2;
export const QUOTE_ALLOWLIST_CODE_BLANK_QUOTE = 3;

export interface QuoteAllowlistFixtureRow {
  readonly name: string;
  readonly token_x: string;
  readonly token_y: string;
  readonly allowed_quote_mints: ReadonlyArray<string>;
  readonly expected_allowed: boolean;
  readonly expected_code: number;
}

export interface QuoteAllowlistOracleRow {
  readonly name: string;
  readonly allowed: boolean;
  readonly code: number;
}

export interface QuoteAllowlistExpected {
  readonly allowed: boolean;
  readonly code: number;
}

interface QuoteAllowlistInputs {
  readonly token_y: string;
  readonly allowed_quote_mints: ReadonlyArray<string>;
}

export function expectedOf(input: QuoteAllowlistInputs): QuoteAllowlistExpected {
  if (input.allowed_quote_mints.length === 0) {
    return { allowed: true, code: QUOTE_ALLOWLIST_CODE_DISABLED };
  }
  if (input.token_y.trim().length === 0) {
    return { allowed: false, code: QUOTE_ALLOWLIST_CODE_BLANK_QUOTE };
  }
  const listed = input.allowed_quote_mints.some(
    (mint) => mint.trim().length > 0 && mint === input.token_y,
  );
  return listed
    ? { allowed: true, code: QUOTE_ALLOWLIST_CODE_ALLOWLISTED }
    : { allowed: false, code: QUOTE_ALLOWLIST_CODE_NOT_ALLOWLISTED };
}

export function expectedOfRow(row: QuoteAllowlistFixtureRow): QuoteAllowlistExpected {
  return expectedOf(row);
}

export function expectedOfOracleRow(row: QuoteAllowlistOracleRow): QuoteAllowlistExpected {
  return { allowed: row.allowed, code: row.code };
}
