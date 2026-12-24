/**
 * Exit quote vs mark comparison for loss-cap overshoot measurement
 * (PRIS-18 ledger proposal 3): logs how far the actual exit proceeds landed
 * from the mark the EXIT decision was taken against.
 */

export interface ExitQuoteVsMarkGap {
  readonly markUsd: number;
  readonly exitQuoteUsd: number;
  readonly gapUsd: number;
  readonly gapPct: number;
}

/**
 * Difference between realized exit proceeds (`exitQuoteUsd`) and the mark at
 * decision time (`markUsd`). Null when either side is unpriceable — a missing
 * mark stays unknown rather than becoming zero.
 */
export function exitQuoteVsMark(
  markUsd: number | null | undefined,
  exitQuoteUsd: number | null | undefined,
): ExitQuoteVsMarkGap | null {
  if (markUsd === null || markUsd === undefined || !Number.isFinite(markUsd)) return null;
  if (exitQuoteUsd === null || exitQuoteUsd === undefined || !Number.isFinite(exitQuoteUsd)) {
    return null;
  }
  const gapUsd = exitQuoteUsd - markUsd;
  return {
    markUsd,
    exitQuoteUsd,
    gapUsd,
    gapPct: markUsd > 0 ? gapUsd / markUsd : 0,
  };
}
