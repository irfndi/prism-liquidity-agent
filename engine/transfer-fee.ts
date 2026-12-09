/**
 * @file Transfer-tax (Robinhood rule 4) screening: reject tokens whose mint
 * charges a transfer fee. Shared by the market gate (engine/market-gate.ts)
 * and the launch branch (engine/program.ts) so one definition of "charges a
 * transfer fee" drives both paths.
 */

/** Single source of truth for the transfer-fee rejection: returns the
 *  rejection reason when the leg's mint charges a transfer fee and fees are
 *  not explicitly allowed, else null. Used by BOTH the market gate loop (for
 *  the specific reason string) and marketLegPasses (for the boolean gate) so
 *  the rule cannot drift between the two. */
export function transferFeeRejectionReason(
  symbol: string | undefined,
  transferFeeEnabled: boolean | undefined,
  allowTransferFeeTokens: boolean | undefined,
): string | null {
  if (transferFeeEnabled === true && allowTransferFeeTokens !== true) {
    return `leg ${symbol ?? "mint"} charges a transfer fee (allowTransferFeeTokens not enabled)`;
  }
  return null;
}
