/**
 * Quote-token allowlist gate (Wave 5).
 *
 * Field evidence (2026-12-30, live 30d proof, 156 trades): "exotic" quote
 * pools — a non-major leg acting as the quote (SOL/HYPE -$13.04, memecoin/SPCX
 * -$2.11, meme/meme) — lost -$15.15 across 3 trades (0% WR, $0.11 total
 * fees) past every one of the 623 existing config keys. The pair's quote leg
 * is the unit of account the position is actually priced in; when it is
 * itself a volatile meme rather than SOL or a stablecoin, IL and exit
 * slippage are priced against a moving yardstick and the small fee stream
 * never pays for the round trip.
 *
 * The gate requires the QUOTE leg — token Y, the DLMM quote convention the
 * engine already prices entries against (`engine/report-quote-cohorts.ts`,
 * `engine/entry-sizing.ts`) — to be an allowlisted quote mint (SOL + USDC +
 * USDT + PYUSD + EURC by default). That rejects `SOL/HYPE` (base SOL, quote
 * HYPE), memecoin/SPCX and meme/meme pools while admitting `WIF/SOL` and
 * `HYPE/USDC` quote-major pools. An explicit empty allowlist
 * (`ALLOWED_QUOTE_MINTS=""`) disables the gate entirely (legacy backward
 * compatibility).
 */

import { SOL_MINT, USDC_MINT } from "./constants.js";
import { EURC_MINT } from "./depeg-liquidity-detector.js";

/** Solana Tether USD mint. */
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
/** Solana PayPal USD mint. */
const PYUSD_MINT = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo";

/** Default quote-token allowlist, in reference order. */
export const DEFAULT_ALLOWED_QUOTE_MINTS: ReadonlyArray<string> = [
  SOL_MINT,
  USDC_MINT,
  USDT_MINT,
  PYUSD_MINT,
  EURC_MINT,
];

/** A fresh mutable default set (never share one Set across callers). */
function defaultAllowedQuoteMints(): ReadonlySet<string> {
  return new Set(DEFAULT_ALLOWED_QUOTE_MINTS);
}

export interface QuoteAllowlistInput {
  readonly tokenX: string;
  readonly tokenY: string;
  readonly tokenXSymbol?: string | undefined;
  readonly tokenYSymbol?: string | undefined;
  /** Configured allowlist. Absent = the built-in default majors; an empty set
   *  explicitly DISABLES the gate (legacy profiles stay admitted). */
  readonly allowedQuoteMints: ReadonlySet<string> | undefined;
}

export interface QuoteAllowlistVerdict {
  /** True when the pool passes (or the allowlist is disabled). */
  readonly allowed: boolean;
  /** `[quote-allowlist]` reasoning when rejected; null otherwise. */
  readonly reason: string | null;
}

function shortMint(mint: string): string {
  return mint.length > 8 ? `${mint.slice(0, 4)}…${mint.slice(-4)}` : mint;
}

/**
 * Evaluate the `[quote-allowlist]` gate for one pool. Pure; a pool whose
 * quote leg (token Y) is not allowlisted is rejected with an actionable
 * reason naming both legs and the remedy (add the mint to
 * ALLOWED_QUOTE_MINTS, or set it empty to disable the allowlist).
 */
export function evaluateQuoteAllowlist(input: QuoteAllowlistInput): QuoteAllowlistVerdict {
  const allowlist = input.allowedQuoteMints ?? defaultAllowedQuoteMints();
  if (allowlist.size === 0) return { allowed: true, reason: null };
  if (allowlist.has(input.tokenY)) {
    return { allowed: true, reason: null };
  }
  const xLabel = `${input.tokenXSymbol ?? "tokenX"} (${shortMint(input.tokenX)})`;
  const yLabel = `${input.tokenYSymbol ?? "tokenY"} (${shortMint(input.tokenY)})`;
  return {
    allowed: false,
    reason:
      `[quote-allowlist] quote leg ${yLabel} is not an allowlisted quote mint ` +
      `(pool ${xLabel} / ${yLabel}) — ` +
      'add the quote mint to ALLOWED_QUOTE_MINTS, or set ALLOWED_QUOTE_MINTS="" to disable the allowlist',
  };
}
