// Frozen oracle for the `config-units` Blood kernel family (volatility
// price-bps normalization + wall-clock cycle windows). Retired from production
// when the family became Blood primary in Phase 4; this copy backs the fixture
// generator, the parity gate and the test-only serve shim. The committed
// fixture (`native/blood/fixtures/config-units-cases.json`) is the contract.

export function volatilityPriceBpsMilliOracle(
  stddevMilliBins: number,
  binStepBps: number,
): number | null {
  if (
    !Number.isFinite(stddevMilliBins) ||
    stddevMilliBins < 0 ||
    !Number.isFinite(binStepBps) ||
    binStepBps < 0
  ) {
    return null;
  }
  return stddevMilliBins * binStepBps;
}

export function isHighVolatilityPriceBpsMilliOracle(
  stddevMilliBins: number,
  binStepBps: number,
  thresholdBps: number,
): boolean {
  if (
    !Number.isFinite(stddevMilliBins) ||
    stddevMilliBins < 0 ||
    !Number.isFinite(binStepBps) ||
    binStepBps <= 0 ||
    !Number.isFinite(thresholdBps) ||
    thresholdBps < 0
  ) {
    return false;
  }
  const priceBpsMilli = stddevMilliBins * binStepBps;
  return priceBpsMilli >= thresholdBps * 1000;
}

export function effectiveCyclesForDurationOracle(durationMs: number, cycleMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  if (!Number.isFinite(cycleMs) || cycleMs <= 0) return 2;
  return Math.max(2, Math.ceil(durationMs / cycleMs));
}
