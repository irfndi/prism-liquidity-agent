// Frozen integer oracle for the `ata-reclaim` guarded sub-dust burn family
// (`native/blood/ata_reclaim_kernels.blood`). Every expected value is
// recomputed from the production predicate in `engine/ata-dust-burn.ts` on
// each parity run, so a stale fixture fails the gate.
import { evaluateAtaDustBurnVerdict } from "../../engine/ata-dust-burn.js";

export interface AtaReclaimFixtureRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly valuation_known: boolean;
  readonly dust_lamports: number;
  readonly max_dust_lamports: number;
  readonly dust_usd_micros: number;
  readonly max_dust_usd_micros: number;
  readonly is_major: boolean;
  readonly is_frozen: boolean;
  readonly token2022_safe: boolean;
  readonly in_open_position: boolean;
  readonly in_active_settlement: boolean;
  readonly in_pending_fee_conversion: boolean;
  readonly is_bot_managed: boolean;
  readonly expected_allowed: boolean;
  readonly expected_code: number;
}

export function expectedOfRow(row: AtaReclaimFixtureRow) {
  const verdict = evaluateAtaDustBurnVerdict({
    enabled: row.enabled,
    valuationKnown: row.valuation_known,
    dustLamports: BigInt(row.dust_lamports),
    maxDustLamports: BigInt(row.max_dust_lamports),
    dustUsdMicros: BigInt(row.dust_usd_micros),
    maxDustUsdMicros: BigInt(row.max_dust_usd_micros),
    isMajor: row.is_major,
    isFrozen: row.is_frozen,
    token2022Safe: row.token2022_safe,
    inOpenPosition: row.in_open_position,
    inActiveSettlement: row.in_active_settlement,
    inPendingFeeConversion: row.in_pending_fee_conversion,
    isBotManaged: row.is_bot_managed,
  });
  return { allowed: verdict.allowed, code: verdict.code };
}

export function expectedOfOracleRow(row: { readonly allowed: boolean; readonly code: number }) {
  return { allowed: row.allowed, code: row.code };
}
