/**
 * Opt-in per-token open-position cap (`MAX_POSITIONS_PER_TOKEN`).
 *
 * A pool's "base"/meme leg can back several different pools — the same token
 * quoted in SOL at two bin steps, or TOKEN/SOL plus TOKEN/USDC. The per-pool
 * cap (`MAX_POSITIONS_PER_POOL`) cannot see that correlation, so a book can
 * stack one token's failure mode across every slot. This helper counts open
 * positions by NON-MAJOR leg mint and refuses a further ENTER on a token that
 * has reached the configured cap.
 *
 * Majors are never capped: the native SOL mint and every configured
 * `STABLECOIN_MINTS` entry are exempt, both as candidate legs and as the
 * matching side of an open position. Legacy position rows without persisted
 * leg mints simply cannot match (unknown is not a block), and a cap of 0 (the
 * default) disables the gate entirely.
 *
 * ENTER-only by design: the caller must not route EXIT or REBALANCE here —
 * capital protection and position management are never capped.
 */

import { SOL_MINT } from "./constants.js";

/** The leg-mint surface the cap reads from an open position. */
interface PerTokenCapPosition {
  readonly tokenXMint?: string | null | undefined;
  readonly tokenYMint?: string | null | undefined;
}

export interface PerTokenPositionCapInput {
  /** Candidate pool leg mints (`PoolState.tokenX` / `tokenY`). */
  readonly candidateTokenMints: ReadonlyArray<string | null | undefined>;
  /** Currently open positions, including ones opened earlier this cycle. */
  readonly openPositions: ReadonlyArray<PerTokenCapPosition>;
  /** `MAX_POSITIONS_PER_TOKEN`; a non-positive or non-finite value disables. */
  readonly maxPositionsPerToken: number;
  /** `STABLECOIN_MINTS` allowlist; allowlisted stables are majors here. */
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
}

export type PerTokenPositionCapVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      /** The non-major candidate mint whose count reached the cap. */
      readonly mint: string;
      readonly openCount: number;
      readonly maxPositionsPerToken: number;
      readonly reason: string;
    };

/** Candidate mints that can carry the cap: present, not SOL, not an
 *  allowlisted stablecoin, deduped in pool-leg order. */
function nonMajorTokenMints(
  candidateTokenMints: ReadonlyArray<string | null | undefined>,
  stablecoinMints: ReadonlySet<string> | undefined,
): string[] {
  const mints: string[] = [];
  for (const mint of candidateTokenMints) {
    if (mint === null || mint === undefined || mint.length === 0) continue;
    if (mint === SOL_MINT) continue;
    if (stablecoinMints?.has(mint) === true) continue;
    if (!mints.includes(mint)) mints.push(mint);
  }
  return mints;
}

/** Open positions holding `mint` on either leg; missing/null mints never match. */
function countOpenPositionsForToken(
  openPositions: ReadonlyArray<PerTokenCapPosition>,
  mint: string,
): number {
  let count = 0;
  for (const position of openPositions) {
    if (position.tokenXMint === mint || position.tokenYMint === mint) count += 1;
  }
  return count;
}

/**
 * Verdict for one candidate pool's ENTER: allowed when the cap is off or every
 * non-major candidate mint still has room, otherwise the first blocked mint
 * (pool-leg order) with its `openCount/cap` for the audit row.
 */
export function checkPerTokenPositionCap(
  input: PerTokenPositionCapInput,
): PerTokenPositionCapVerdict {
  if (!Number.isFinite(input.maxPositionsPerToken) || input.maxPositionsPerToken <= 0) {
    return { allowed: true };
  }
  const candidateMints = nonMajorTokenMints(input.candidateTokenMints, input.stablecoinMints);
  for (const mint of candidateMints) {
    const openCount = countOpenPositionsForToken(input.openPositions, mint);
    if (openCount >= input.maxPositionsPerToken) {
      return {
        allowed: false,
        mint,
        openCount,
        maxPositionsPerToken: input.maxPositionsPerToken,
        reason:
          `[token-position-cap] Per-token position cap reached for mint ${mint} ` +
          `(${openCount}/${input.maxPositionsPerToken} open) — refusing ENTER on ` +
          `another pool sharing this token`,
      };
    }
  }
  return { allowed: true };
}
