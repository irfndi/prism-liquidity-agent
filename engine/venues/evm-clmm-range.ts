/**
 * Pure single-sided range math for the Base / BSC CLMM micro-canary.
 *
 * The ENTER deposits settlement QUOTE only, so the band must sit strictly on
 * the quote side of the active tick: below spot when the quote is token1
 * (USDC on Base, USDT on BSC when it sorts second), mirrored above spot when
 * the quote is token0. Every band edge is aligned onto the pool's tick spacing
 * and validated against the full tick range, so a collapsed, crossing or
 * non-finite band fails closed instead of producing an unusable mint.
 *
 * Exits must mirror that geometry: for quote=token1 the resting (all-quote)
 * state is `tick >= tickUpper` and the ADVERSE (100% volatile base) side is
 * `tick < tickLower`; for quote=token0 the resting state is `tick < tickLower`
 * and the adverse side is `tick > tickUpper`.
 */

export interface BelowSpotTicksInput {
  readonly currentTick: number;
  readonly tickSpacing: number;
  readonly lowerDropPct: number;
  readonly upperDropPct: number;
  readonly quoteIsToken0: boolean;
}

export interface BelowSpotTicks {
  readonly tickLower: number;
  readonly tickUpper: number;
}

const MIN_TICK = -887_272;
const MAX_TICK = 887_272;
const TICK_BASE = 1.0001;

function isDropFraction(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value < 1;
}

/** Whole ticks crossed by a `dropPct` fall from spot (strictly negative). */
function dropTickDelta(dropPct: number): number | null {
  const delta = Math.floor(Math.log(1 - dropPct) / Math.log(TICK_BASE));
  return Number.isSafeInteger(delta) && delta < 0 ? delta : null;
}

function alignDown(tick: number, spacing: number): number {
  return Math.floor(tick / spacing) * spacing;
}

function alignUp(tick: number, spacing: number): number {
  return Math.ceil(tick / spacing) * spacing;
}

function strictlyBelow(tick: number, currentTick: number, spacing: number): number {
  let candidate = alignDown(tick, spacing);
  while (candidate >= currentTick) candidate -= spacing;
  return candidate;
}

function strictlyAbove(tick: number, currentTick: number, spacing: number): number {
  let candidate = alignUp(tick, spacing);
  while (candidate <= currentTick) candidate += spacing;
  return candidate;
}

function validateTicks(
  ticks: BelowSpotTicks,
  currentTick: number,
  quoteIsToken0: boolean,
): BelowSpotTicks | null {
  if (ticks.tickLower < MIN_TICK || ticks.tickUpper > MAX_TICK) return null;
  if (ticks.tickLower >= ticks.tickUpper) return null;
  if (quoteIsToken0 ? ticks.tickLower <= currentTick : ticks.tickUpper >= currentTick) return null;
  return ticks;
}

function belowSpotInputsValid(input: BelowSpotTicksInput): boolean {
  if (
    !Number.isSafeInteger(input.currentTick) ||
    input.currentTick < MIN_TICK ||
    input.currentTick > MAX_TICK
  ) {
    return false;
  }
  if (!Number.isSafeInteger(input.tickSpacing) || input.tickSpacing <= 0) return false;
  if (!isDropFraction(input.lowerDropPct) || !isDropFraction(input.upperDropPct)) return false;
  return input.upperDropPct < input.lowerDropPct;
}

/**
 * Align a `[lowerDropPct, upperDropPct]` band onto `tickSpacing` strictly on
 * the single-sided QUOTE side of the active tick, so the mint deposits only the
 * settlement quote token (zero entry swap).
 *
 * Returns null (fail closed) for non-finite / out-of-range ticks, a crossing or
 * collapsed band, an invalid spacing or drop fractions.
 */
export function computeBelowSpotSingleSidedTicks(
  input: BelowSpotTicksInput,
): BelowSpotTicks | null {
  if (!belowSpotInputsValid(input)) return null;
  const farDelta = dropTickDelta(input.lowerDropPct);
  const nearDelta = dropTickDelta(input.upperDropPct);
  if (farDelta === null || nearDelta === null) return null;
  const spacing = input.tickSpacing;
  const currentTick = input.currentTick;
  if (input.quoteIsToken0) {
    // Mirrored above spot: the deeper drop is the HIGHER price edge, so the far
    // distance maps to tickUpper and the near distance to tickLower.
    return validateTicks(
      {
        tickLower: strictlyAbove(currentTick - nearDelta, currentTick, spacing),
        tickUpper: strictlyAbove(currentTick - farDelta, currentTick, spacing),
      },
      currentTick,
      true,
    );
  }
  return validateTicks(
    {
      tickLower: strictlyBelow(currentTick + farDelta, currentTick, spacing),
      tickUpper: strictlyBelow(currentTick + nearDelta, currentTick, spacing),
    },
    currentTick,
    false,
  );
}
