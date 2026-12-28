// Frozen parity/test oracle for the `ticket-sizing` percentage ceiling.
//
// `applyEntryPercentageCeiling` became a Blood-primary `ticket-sizing`
// `pct_capped_micro` decision (Phase 4 subkernel batch); this copy freezes the
// retired TS formula used by the fixture generator, parity gate and Lean
// parity tests. The committed fixture table is the contract.
import {
  compareUsdMicroTimes,
  microUsdToUsd,
  usdToMicroUsd,
  usdToMicroUsdScaled,
} from "../../engine/fixed-usd.js";

function percentageCeilingActive(
  sizeUsd: number,
  equityUsd: number,
  maxEntrySizePct: number | undefined,
): maxEntrySizePct is number {
  return (
    Number.isFinite(sizeUsd) &&
    maxEntrySizePct !== undefined &&
    Number.isFinite(maxEntrySizePct) &&
    maxEntrySizePct > 0 &&
    Number.isFinite(equityUsd) &&
    equityUsd > 0
  );
}

export function frozenApplyEntryPercentageCeiling(
  sizeUsd: number,
  equityUsd: number,
  maxEntrySizePct: number | undefined,
): number {
  if (!percentageCeilingActive(sizeUsd, equityUsd, maxEntrySizePct)) return sizeUsd;
  const sizeMicro = usdToMicroUsd(sizeUsd);
  const equityMicro = usdToMicroUsd(equityUsd);
  const capMicro = usdToMicroUsdScaled(equityUsd, maxEntrySizePct);
  if (sizeMicro === null || equityMicro === null || capMicro === null) return sizeUsd;
  if (compareUsdMicroTimes(equityMicro, maxEntrySizePct, sizeMicro) !== -1) return sizeUsd;
  const cappedUsd = microUsdToUsd(capMicro < sizeMicro ? capMicro : sizeMicro);
  return cappedUsd < sizeUsd ? cappedUsd : sizeUsd;
}
