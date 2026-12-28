/**
 * Frozen synchronous replay copy of the retired provenance comparability
 * predicate for the offline backtest simulator only.
 *
 * Live paths dispatch the Blood `provenance` kernel
 * (`evaluateStatsSourceComparableKernel` in `engine/blood-provenance-kernels.ts`)
 * and carry no TypeScript twin. The offline simulator is synchronous by design,
 * so it keeps this frozen copy of the exact previous decision; it is not
 * imported by any live/scan path.
 */
export interface ReplayMeasuredStatsProvenance {
  readonly source: string | undefined;
  readonly provider: string | undefined;
}

function replayMeasured(source: string | undefined): boolean {
  return source === "datapi" || source === "geckoterminal";
}

export function replayStatsSourceComparable(
  current: ReplayMeasuredStatsProvenance,
  reference: ReplayMeasuredStatsProvenance,
): boolean {
  if (!replayMeasured(current.source) || !replayMeasured(reference.source)) return false;
  if (current.source !== reference.source) return false;
  if (current.provider !== undefined && reference.provider !== undefined) {
    return current.provider === reference.provider;
  }
  return true;
}
