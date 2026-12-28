// Frozen oracle for the `exit-impact` Blood kernel family (integer-exact
// 1e-12 USD fixed legs + cap comparison). Retired from production when the
// family became Blood primary in Phase 4 batch 19; this copy backs the fixture
// generator, the parity gate and the test-only serve shim. The committed
// fixture (`native/blood/fixtures/exit-impact-cases.json`) is the contract.

/** USD scale for the integer guard: 1e-12 USD units (docs/money-float-audit.md). */
const USD_FIXED_SCALE_POW = 12;

/** Impact cap scale: 1e-7 fraction units (0.001 bp), the production cap units. */
const IMPACT_CAP_POW = 7;
const IMPACT_CAP_SCALE = 10n ** BigInt(IMPACT_CAP_POW);

export interface ExitImpactFixedLegs {
  readonly spot: bigint | null;
  readonly quoted: bigint | null;
}

function decimalOf(value: number): { readonly digits: bigint; readonly exponent: number } | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (match === null) return null;
  const whole = match[1] ?? "";
  const frac = match[2] ?? "";
  const exp = match[3] === undefined ? 0 : Number(match[3]);
  const digits = BigInt(whole + frac);
  if (digits <= 0n) return null;
  return { digits, exponent: exp - frac.length };
}

function roundScaled(scaled: bigint, shift: number): bigint {
  if (shift >= 0) return scaled * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return (scaled + divisor / 2n) / divisor;
}

function atomicFixedUsd(amountAtomic: bigint, decimals: number, priceUsd: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 24) return null;
  if (amountAtomic < 0n) return null;
  const price = decimalOf(priceUsd);
  if (price === null) return null;
  return roundScaled(amountAtomic * price.digits, price.exponent + USD_FIXED_SCALE_POW - decimals);
}

function fixedUsdFromUsd(usd: number): bigint | null {
  const value = decimalOf(usd);
  if (value === null) return null;
  const fixed = roundScaled(value.digits, value.exponent + USD_FIXED_SCALE_POW);
  return fixed > 0n ? fixed : null;
}

function impactCapUnits(maxPct: number): bigint | null {
  if (!Number.isFinite(maxPct) || maxPct < 0) return null;
  if (maxPct === 0) return 0n;
  const value = decimalOf(maxPct);
  if (value === null) return null;
  return roundScaled(value.digits, value.exponent + IMPACT_CAP_POW);
}

function blocksAtFixedUsd(
  spotFixed: bigint | null,
  quotedFixed: bigint | null,
  maxPct: number | undefined,
): boolean {
  if (spotFixed === null || spotFixed <= 0n) return false;
  if (quotedFixed === null || quotedFixed >= spotFixed) return false;
  if (maxPct === undefined) return false;
  const capUnits = impactCapUnits(maxPct);
  if (capUnits === null) return false;
  return capUnits * spotFixed < (spotFixed - quotedFixed) * IMPACT_CAP_SCALE;
}

export function exitImpactLegsFixedUsd(input: {
  readonly quotedOutputAtomic: bigint;
  readonly buyDecimals: number;
  readonly buyPriceUsd: number;
  readonly spotValueUsd: number;
}): ExitImpactFixedLegs {
  return {
    spot: fixedUsdFromUsd(input.spotValueUsd),
    quoted: atomicFixedUsd(input.quotedOutputAtomic, input.buyDecimals, input.buyPriceUsd),
  };
}

export function exceedsExitImpactFixedUsd(input: {
  readonly quotedOutputAtomic: bigint;
  readonly buyDecimals: number;
  readonly buyPriceUsd: number;
  readonly spotValueUsd: number;
  readonly maxPct: number | undefined;
  readonly enabled: boolean | undefined;
}): boolean {
  if (input.enabled === false) return false;
  if (input.maxPct === undefined || !Number.isFinite(input.maxPct)) return false;
  const { spot, quoted } = exitImpactLegsFixedUsd(input);
  return blocksAtFixedUsd(spot, quoted, input.maxPct);
}

/** BigInt reference for the live `exit_impact_blocks_units` kernel (1e-7 cap units). */
export function exitImpactBlocksUnitsOracle(
  spotFixed: bigint,
  quotedFixed: bigint,
  capUnits: bigint,
): boolean {
  if (spotFixed <= 0n || quotedFixed >= spotFixed) return false;
  if (capUnits < 0n || capUnits >= IMPACT_CAP_SCALE) return false;
  return capUnits * spotFixed < (spotFixed - quotedFixed) * IMPACT_CAP_SCALE;
}
