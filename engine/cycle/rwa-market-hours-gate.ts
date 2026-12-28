/**
 * Wired RWA market-hours gate helpers (`engine/market-hours.ts`): shared
 * reason strings for the ENTER rejection (all lanes + proposals) and the
 * deterministic confidence-1 EXIT of open positions while closed.
 *
 * The gate decision is Blood primary (`ops-market-guards` family,
 * `rwa_market_hours_*` kernels); the NYSE calendar / pre-close buffer and
 * mint classification stay TypeScript host projections.
 *
 * Failure policy: ENTER blocks fail CLOSED (blocking new exposure when the
 * protective gate cannot decide); EXIT recommendations fail SAFE (never
 * force-liquidate on a kernel outage).
 */
import { isUsEquityMarketOpen } from "../market-hours.js";
import { rwaMarketHoursKernel } from "../blood-ops-market-guards-kernels.js";

type RwaPoolView = {
  readonly tokenX: string;
  readonly tokenY: string;
  readonly tokenXSymbol?: string;
  readonly tokenYSymbol?: string;
};

type RwaGuardConfigView = {
  readonly rwaMarketHoursGuardEnabled?: boolean;
  readonly rwaMints?: ReadonlySet<string>;
  readonly rwaPreCloseBufferMinutes?: number;
};

const DEFAULT_RWA_PRE_CLOSE_BUFFER_MINUTES = 15;

function poolPairLabel(pool: RwaPoolView): string {
  return pool.tokenXSymbol && pool.tokenYSymbol
    ? `${pool.tokenXSymbol}/${pool.tokenYSymbol}`
    : pool.tokenX;
}

function containsMint(mints: Iterable<string>, mint: string): boolean {
  for (const candidate of mints) {
    if (candidate === mint) return true;
  }
  return false;
}

function gateInput(
  nowMs: number,
  pool: RwaPoolView,
  config: RwaGuardConfigView,
  hasOpenPosition: boolean,
) {
  const rwaMints = config.rwaMints ?? [];
  const buffer = config.rwaPreCloseBufferMinutes ?? DEFAULT_RWA_PRE_CLOSE_BUFFER_MINUTES;
  return {
    enabled: config.rwaMarketHoursGuardEnabled === true,
    isRwa: containsMint(rwaMints, pool.tokenX) || containsMint(rwaMints, pool.tokenY),
    marketOpen: isUsEquityMarketOpen(nowMs, buffer),
    hasOpenPosition,
  };
}

export async function rwaMarketHoursEnterBlockReason(
  nowMs: number,
  pool: RwaPoolView,
  config: RwaGuardConfigView,
): Promise<string | null> {
  const input = gateInput(nowMs, pool, config, false);
  const verdict = await rwaMarketHoursKernel(input);
  const blockEnter = verdict === null ? input.enabled && input.isRwa : verdict.blockEnter;
  if (!blockEnter) return null;
  return `[rwa-market-closed] US equity market closed — RWA pool ${poolPairLabel(pool)} ENTER blocked`;
}

export async function rwaMarketHoursExitReason(
  nowMs: number,
  pool: RwaPoolView,
  config: RwaGuardConfigView,
): Promise<string | null> {
  const input = gateInput(nowMs, pool, config, true);
  const verdict = await rwaMarketHoursKernel(input);
  const recommendExit = verdict === null ? false : verdict.recommendExit;
  if (!recommendExit) return null;
  return `[rwa-market-closed] US equity market closed — RWA pool ${poolPairLabel(pool)} EXIT on open position`;
}
