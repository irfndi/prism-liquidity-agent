/**
 * Position-mark decimal provenance.
 *
 * The mark's raw leg amounts (`totalXAmount`/`totalYAmount`) are atomic units;
 * only the decimals turn them into token quantities. Those decimals used to
 * come straight from the cached DLMM client's mutable `tokenX`/`tokenY` mint
 * objects. `refetchStates()` rebuilds those objects from batched mint-account
 * reads, and the SDK's `unpackMint` does not verify that the account it
 * decoded belongs to the requested mint — one desynced read swaps the
 * decimals and the mark prices each leg with the other leg's scale.
 *
 * Field basis (prism-new 2026-12-27 16:49Z, TAPP/SOL): a $47 single-sided-y
 * position was force-rebalanced, then two fresh reads >61s apart returned
 * $26,444.77 and $21,747.13. TAPP is 6 decimals, SOL 9, so the swapped client
 * divided SOL's lamports by TAPP's 6 (1,000×) and TAPP's base units by SOL's 9
 * (1/1,000); the corroborator then accepted a 46,170% phantom peak.
 *
 * `KNOWN_MINT_DECIMALS` and the persisted Data-API metadata cache are keyed by
 * the mint ADDRESS, not by a client slot, so a client refresh cannot swap
 * them. When either pins a leg, it is authoritative. A demonstrated client
 * mismatch with no authoritative value to repair every leg fails closed to an
 * unknown mark so mark-gated exits skip instead of voting on a broken scale.
 */
import { createLogger } from "../../logger.js";
import type { MeteoraDlmmClient } from "../types-and-constants.js";
import { KNOWN_MINT_DECIMALS } from "./prices-and-metadata.js";

const logger = createLogger("adapter-service");

/** Bound for the per-process mismatch-warning dedupe. */
const MAX_MARK_DECIMAL_MISMATCH_WARNINGS = 200;
const warnedMismatches = new Set<string>();

interface MarkLegDecimals {
  readonly decimalsX: number;
  readonly decimalsY: number;
}

function isValidMintDecimals(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 255;
}

function markDecimalsUsable(decimalsX: number, decimalsY: number): boolean {
  return isValidMintDecimals(decimalsX) && isValidMintDecimals(decimalsY);
}

function clientDecimalsTrusted(input: {
  readonly clientX: number;
  readonly clientY: number;
  readonly authorityX: number | undefined;
  readonly authorityY: number | undefined;
}): boolean {
  return (
    (input.authorityX === undefined || input.authorityX === input.clientX) &&
    (input.authorityY === undefined || input.authorityY === input.clientY)
  );
}

/** A leg whose public key no longer pins to lbPair describes a different pool. */
function markLegsPinnedToLbPair(dlmm: MeteoraDlmmClient): boolean {
  return (
    dlmm.tokenX.publicKey.equals(dlmm.lbPair.tokenXMint) &&
    dlmm.tokenY.publicKey.equals(dlmm.lbPair.tokenYMint)
  );
}

function authoritativeMintDecimals(
  mint: string,
  cachedMintDecimals: (mint: string) => number | undefined,
): number | undefined {
  return KNOWN_MINT_DECIMALS.get(mint)?.decimals ?? cachedMintDecimals(mint);
}

function warnClientDecimalMismatch(input: {
  readonly poolAddress: string;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly clientDecimalsX: number;
  readonly clientDecimalsY: number;
  readonly authoritativeDecimalsX: number;
  readonly authoritativeDecimalsY: number;
}): void {
  const key =
    `${input.poolAddress}|${input.tokenXMint}:${input.clientDecimalsX}->${input.authoritativeDecimalsX}` +
    `|${input.tokenYMint}:${input.clientDecimalsY}->${input.authoritativeDecimalsY}`;
  if (warnedMismatches.has(key)) return;
  warnedMismatches.add(key);
  if (warnedMismatches.size > MAX_MARK_DECIMAL_MISMATCH_WARNINGS) warnedMismatches.clear();
  logger.warn(
    "DLMM client mint decimals disagree with address-keyed metadata — authoritative decimals applied",
    {
      pool: input.poolAddress,
      tokenXMint: input.tokenXMint,
      tokenYMint: input.tokenYMint,
      clientDecimalsX: input.clientDecimalsX,
      clientDecimalsY: input.clientDecimalsY,
      authoritativeDecimalsX: input.authoritativeDecimalsX,
      authoritativeDecimalsY: input.authoritativeDecimalsY,
    },
  );
}

/**
 * Resolve the mark's leg decimals from address-keyed authorities.
 *
 * Returns null when the client legs no longer pin to `lbPair`, when a decimal
 * is unusable, or when a detected client swap cannot be repaired with
 * authoritative decimals for BOTH legs. Unknown mints with no swap evidence
 * keep the client value after the pin check.
 */
export function resolveMarkLegDecimals(input: {
  readonly poolAddress: string;
  readonly dlmm: MeteoraDlmmClient;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  /** Cached address-keyed decimals for a mint (no I/O). */
  readonly cachedMintDecimals: (mint: string) => number | undefined;
}): MarkLegDecimals | null {
  const { poolAddress, dlmm, tokenXMint, tokenYMint, cachedMintDecimals } = input;
  if (!markLegsPinnedToLbPair(dlmm)) return null;
  const clientDecimalsX = dlmm.tokenX.mint.decimals;
  const clientDecimalsY = dlmm.tokenY.mint.decimals;
  const authoritativeDecimalsX = authoritativeMintDecimals(tokenXMint, cachedMintDecimals);
  const authoritativeDecimalsY = authoritativeMintDecimals(tokenYMint, cachedMintDecimals);
  const decimalsX = authoritativeDecimalsX ?? clientDecimalsX;
  const decimalsY = authoritativeDecimalsY ?? clientDecimalsY;
  if (!markDecimalsUsable(decimalsX, decimalsY)) return null;
  if (
    clientDecimalsTrusted({
      clientX: clientDecimalsX,
      clientY: clientDecimalsY,
      authorityX: authoritativeDecimalsX,
      authorityY: authoritativeDecimalsY,
    })
  ) {
    return { decimalsX, decimalsY };
  }
  // A demonstrated mismatch means the client's mint objects are desynced.
  // Without address-keyed authorities for both legs the mark is unknowable.
  if (authoritativeDecimalsX === undefined || authoritativeDecimalsY === undefined) return null;
  warnClientDecimalMismatch({
    poolAddress,
    tokenXMint,
    tokenYMint,
    clientDecimalsX,
    clientDecimalsY,
    authoritativeDecimalsX,
    authoritativeDecimalsY,
  });
  return { decimalsX, decimalsY };
}
