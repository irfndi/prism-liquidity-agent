/**
 * Wired RWA market-hours gate helpers (`engine/market-hours.ts`): shared
 * reason strings for the ENTER rejection (all lanes + proposals) and the
 * deterministic confidence-1 EXIT of open positions while closed.
 */
import { evaluateRwaMarketHoursGate } from "../market-hours.js";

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

function poolPairLabel(pool: RwaPoolView): string {
  return pool.tokenXSymbol && pool.tokenYSymbol
    ? `${pool.tokenXSymbol}/${pool.tokenYSymbol}`
    : pool.tokenX;
}

function evaluatePoolGate(
  nowMs: number,
  pool: RwaPoolView,
  config: RwaGuardConfigView,
  hasOpenPosition: boolean,
) {
  const input = {
    nowMs,
    tokenXMint: pool.tokenX,
    tokenYMint: pool.tokenY,
    rwaMints: config.rwaMints ?? [],
    enabled: config.rwaMarketHoursGuardEnabled === true,
    hasOpenPosition,
  };
  const preCloseBufferMinutes = config.rwaPreCloseBufferMinutes;
  if (preCloseBufferMinutes !== undefined) {
    return evaluateRwaMarketHoursGate({ ...input, preCloseBufferMinutes });
  }
  return evaluateRwaMarketHoursGate(input);
}

export function rwaMarketHoursEnterBlockReason(
  nowMs: number,
  pool: RwaPoolView,
  config: RwaGuardConfigView,
): string | null {
  const gate = evaluatePoolGate(nowMs, pool, config, false);
  if (!gate.blockEnter) return null;
  return `[rwa-market-closed] US equity market closed — RWA pool ${poolPairLabel(pool)} ENTER blocked`;
}

export function rwaMarketHoursExitReason(
  nowMs: number,
  pool: RwaPoolView,
  config: RwaGuardConfigView,
): string | null {
  const gate = evaluatePoolGate(nowMs, pool, config, true);
  if (!gate.recommendExit) return null;
  return `[rwa-market-closed] US equity market closed — RWA pool ${poolPairLabel(pool)} EXIT on open position`;
}
