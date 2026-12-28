// Frozen reference for the settlement dyadic-probe kernel family
// (`native/blood/probe_kernels.blood`). Production calls dispatch through
// `engine/blood-probe-kernels.ts`; this copy stays out of production code and
// serves the fixture generator, parity fixture-staleness check and Lean parity
// test after the engine-side TypeScript mirror was retired.

export const SETTLEMENT_IMPACT_PROBE_DIVISORS = [2, 4, 8] as const;

export function settlementProbeChunk(amountAtomic: bigint, divisor: number): bigint {
  return amountAtomic / BigInt(divisor);
}

export function settlementProbeRemainder(amountAtomic: bigint, chunkAtomic: bigint): bigint {
  return amountAtomic - chunkAtomic;
}

export function isUsableProbeChunk(
  chunkAtomic: bigint,
  amountAtomic: bigint,
  previous: bigint,
): boolean {
  return chunkAtomic > 0n && chunkAtomic < amountAtomic && chunkAtomic !== previous;
}
