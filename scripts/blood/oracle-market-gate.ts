// Parity/test oracle for the `market-gate` Blood kernel family.
//
// Retired from production in phase 4 batch 5: the engine now calls the Blood
// kernel as the sole implementation. This copy stays as the frozen parity
// oracle for fixture generation and exactness tests.

/** Exact `fees24h × 365 × 100 / tvl < minFeeApr` over micro-USD operands and
 *  the ppm threshold: `feesMicro × 365 × 1e6 < minAprPpm × tvlMicro`. */
export function feeAprBelowFloorMicro(
  feesMicro: bigint,
  tvlMicro: bigint,
  minAprPpm: number,
): boolean {
  return feesMicro * 365n * 1_000_000n < BigInt(minAprPpm) * tvlMicro;
}

/** Exact `volume24h / tvl < minTurnover` over micro-USD operands and the ppm
 *  threshold: `volumeMicro × 1e6 < minTurnoverPpm × tvlMicro`. */
export function turnoverBelowFloorMicro(
  volumeMicro: bigint,
  tvlMicro: bigint,
  minTurnoverPpm: number,
): boolean {
  return volumeMicro * 1_000_000n < BigInt(minTurnoverPpm) * tvlMicro;
}

/** Exact `volume24h / tvl > maxTurnover` (wash ceiling) over micro-USD
 *  operands and the ppm threshold: `volumeMicro × 1e6 > maxTurnoverPpm × tvlMicro`. */
export function turnoverAboveCeilingMicro(
  volumeMicro: bigint,
  tvlMicro: bigint,
  maxTurnoverPpm: number,
): boolean {
  return volumeMicro * 1_000_000n > BigInt(maxTurnoverPpm) * tvlMicro;
}
