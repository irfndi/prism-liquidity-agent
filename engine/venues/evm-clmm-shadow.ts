/**
 * Live-vs-paper shadow drift at the executor's open/close boundary.
 *
 * Only gas is measurable there: no fill price, fees or net PnL exist yet, and a
 * fabricated zero would fake a healthy drift. Kept out of the executor module
 * so that file stays focused on planning/signing.
 */
import {
  EVM_LIVE_SHADOW_DEFAULT_TOLERANCE,
  compareEvmLiveVsPaperShadow,
  type EvmShadowDriftComparison,
  type EvmShadowDriftTolerance,
  type EvmTradeSnapshot,
} from "./evm-live-guardrails.js";

export function evmShadowFor(
  gasPaidUsd: number,
  paperShadow: EvmTradeSnapshot | null | undefined,
  tolerance: EvmShadowDriftTolerance | undefined,
): EvmShadowDriftComparison | null {
  if (paperShadow === null || paperShadow === undefined) return null;
  return compareEvmLiveVsPaperShadow(
    { fillPriceUsd: null, gasUsd: gasPaidUsd, feesUsd: null, netPnlUsd: null },
    paperShadow,
    tolerance ?? EVM_LIVE_SHADOW_DEFAULT_TOLERANCE,
  );
}
