// Shared host projection for the downtrend-guard Blood parity fixture
// (`scripts/blood/gen-downtrend-guard-fixtures.ts` and
// `scripts/blood/parity-downtrend-guard.ts`).
//
// Mirrors `fractionToBps` / `usdToMicroUsd` / `positiveFinite` in
// `engine/downtrend-entry-guard.ts` and `engine/fixed-usd.ts`.
import { fractionToBps } from "../../engine/downtrend-entry-guard.js";
import { usdToMicroUsd } from "../../engine/fixed-usd.js";

export interface BpsProjection {
  readonly known: boolean;
  readonly bps: number;
}

export interface MicroProjection {
  readonly known: boolean;
  readonly micro: number;
}

export interface CombinedGuardProjection {
  readonly tokenKnown: boolean;
  readonly tokenMicro: number;
  readonly floorKnown: boolean;
  readonly floorMicro: number;
  readonly drawdown: BpsProjection;
  readonly change24h: BpsProjection;
  readonly change1h: BpsProjection;
}

export function projectBps(value: number | null): BpsProjection {
  const bps = fractionToBps(value);
  return { known: bps !== null, bps: bps ?? 0 };
}

export function positiveFinite(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function quantizePositive(name: string, value: number | null): MicroProjection {
  const positive = positiveFinite(value);
  if (positive === null) return { known: false, micro: 0 };
  const micro = usdToMicroUsd(positive);
  if (micro === null) throw new Error(`${name}: did not quantize`);
  if (!Number.isSafeInteger(Number(micro))) {
    throw new Error(`${name}: micro exceeds safe integer`);
  }
  return { known: true, micro: Number(micro) };
}

export function projectCombinedGuard(input: {
  readonly tokenMcapUsd: number | null;
  readonly tokenFdvUsd: number | null;
  readonly minTokenMcapUsd: number | null;
  readonly drawdownPct: number | null;
  readonly change24hPct: number | null;
  readonly change1hPct: number | null;
}): CombinedGuardProjection {
  const tokenValue = positiveFinite(input.tokenMcapUsd) ?? positiveFinite(input.tokenFdvUsd);
  const token = quantizePositive("token mcap", tokenValue);
  const floor = quantizePositive("min mcap", input.minTokenMcapUsd);
  return {
    tokenKnown: token.known,
    tokenMicro: token.micro,
    floorKnown: floor.known,
    floorMicro: floor.micro,
    drawdown: projectBps(input.drawdownPct),
    change24h: projectBps(input.change24hPct),
    change1h: projectBps(input.change1hPct),
  };
}
