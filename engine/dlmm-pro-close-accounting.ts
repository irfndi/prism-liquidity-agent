/**
 * Pure close-accounting composition for the live Meteora DLMM Pro lane.
 *
 * The adapter measures the close from wallet deltas: the pool legs (token X/Y
 * SPL balances, including claimed fees and same-mint rewards), the native-SOL
 * delta (unwrapped SOL principal / rewards + position rent refund − exit fees)
 * and the direct-leg composition settlement would never sell (native SOL plus
 * allowlisted stablecoin legs). The realized identity must count BOTH the
 * token legs and the native-SOL delta exactly once:
 *
 * - a 100%-SOL position closes with zero token-leg delta and the entire
 *   principal in the native delta (field 2026-12-27 `7nafFDet…`: `$25.00`
 *   deposited booked `-$25.00` because the native leg was dropped);
 * - a mixed SOL/token close drops the native SOL side (field `Eurce6Gk…`
 *   booked `-$5.21` against ~`-$4.01` of chain truth).
 *
 * Stablecoin legs already sit inside the token-leg deltas, so the direct-leg
 * total is persisted for audit only — it is never added on top of the gross.
 *
 * No I/O: the cycle owns persistence and the adapter owns the wallet reads.
 */
import { SOL_MINT } from "./constants.js";
import { computeRealizedPnlSol } from "./pnl.js";
import type { VenueClaimedReward, VenueExitResult } from "./venue-execution.js";

export interface DlmmProCloseAccountingInput {
  readonly depositedUsd: number;
  readonly entrySolPriceUsd: number | null;
  readonly exitSolPriceUsd: number | null;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
  readonly priorClaimUnpriced: boolean;
  /** Modeled close costs actually passed to the adapter for this close. */
  readonly closeCostsUsd: number | null;
  readonly exit: VenueExitResult;
}

/** Auditable close components + the both-legs-or-NULL realized figures. */
export interface DlmmProCloseAccounting {
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol: number | null;
  /** Total gross proceeds (token legs + native SOL delta); null when unpriced. */
  readonly grossWithdrawnUsd: number | null;
  /** Settlement-composition subset of the gross (native SOL + stable legs). */
  readonly directLegProceedsUsd: number | null;
  readonly closeCostsUsd: number | null;
  readonly closeTxSignatures: ReadonlyArray<string> | null;
}

function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/**
 * Rewards the adapter's realized value does NOT measure. The close's wallet
 * baseline covers only the pool legs plus native SOL; a reward mint outside
 * those mints is omitted from `realizedPnlUsd` even though it left the
 * position. Add every such swept reward exactly once, and make the value
 * unknown (NULL) when any of them is unpriceable.
 */
function outsideSweptRewardsUsd(
  tokenXMint: string,
  tokenYMint: string,
  swept: ReadonlyArray<VenueClaimedReward>,
) {
  const measuredMints = new Set([tokenXMint, tokenYMint, SOL_MINT]);
  let extraUsd = 0;
  let unpriced = false;
  for (const reward of swept) {
    // Already inside the measured pool-leg / SOL wallet deltas.
    if (measuredMints.has(reward.mint)) continue;
    if (reward.amountUsd === null || !Number.isFinite(reward.amountUsd)) {
      unpriced = true;
      continue;
    }
    extraUsd += reward.amountUsd;
  }
  return { extraUsd, unpriced };
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- persisted-JSON audit field: the runtime shape is checked here before narrowing, and the caller is this module's own persisted-row parser. */
/** Persisted signature list; null for legacy rows, malformed values and non-arrays. */
export function closeTxSignaturesOrNull(value: unknown): ReadonlyArray<string> | null {
  if (!Array.isArray(value)) return null;
  const signatures: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    signatures.push(entry);
  }
  return signatures;
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion */

/**
 * Compose the closed row's realized value and audit fields.
 *
 * An unpriceable/ambiguous completed claim or an unpriced outside-mint reward
 * makes the booked proceeds incomplete: realized stays NULL (both-legs-or-NULL),
 * never an understated figure that would suppress or inflate later accounting.
 */
export function computeDlmmProCloseAccounting(
  input: DlmmProCloseAccountingInput,
): DlmmProCloseAccounting {
  const outsideRewards = outsideSweptRewardsUsd(
    input.tokenXMint,
    input.tokenYMint,
    input.exit.sweptRewards,
  );
  const measuredRealized = input.exit.realizedPnlUsd;
  const realized =
    input.priorClaimUnpriced || outsideRewards.unpriced || measuredRealized === null
      ? null
      : measuredRealized + outsideRewards.extraUsd;
  const proceedsUsd = realized === null ? null : realized + input.depositedUsd;
  const realizedPnlSol = computeRealizedPnlSol({
    proceedsUsd,
    basisUsd: input.depositedUsd,
    entrySolPriceUsd: input.entrySolPriceUsd,
    exitSolPriceUsd: input.exitSolPriceUsd,
  });
  return {
    realizedPnlUsd: realized,
    realizedPnlSol,
    grossWithdrawnUsd: finiteNonNegativeOrNull(input.exit.grossWithdrawnUsd),
    directLegProceedsUsd: finiteNonNegativeOrNull(input.exit.directLegProceedsUsd),
    closeCostsUsd: finiteNonNegativeOrNull(input.closeCostsUsd),
    closeTxSignatures: input.exit.txSignatures.length > 0 ? [...input.exit.txSignatures] : null,
  };
}
