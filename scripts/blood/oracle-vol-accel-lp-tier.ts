// Frozen integer oracle for the `vol-accel-lp-tier` Blood kernel family.
//
// This is the integer projection of the ENTER-only volume acceleration +
// LP-wallet tiering gate (engine/vol-accel-lp-tier.ts):
// - volume acceleration: `vol1h * 24 * 10000 >= minAccelBps * vol24h`
//   (exact cross-multiplication; 0 = off; unknown/zero inputs fail open);
// - LP-wallet tier: `< 20` skips, `20..49` halves the ticket, `>= 50` is
//   full size (disabled or unknown count is inert).
//
// It backs fixture generation, the parity gate and the Lean parity rows; the
// production call site dispatches the Blood kernel with a TS fallback.

export interface VolAccelLpTierCase {
  readonly name: string;
  readonly min_accel_bps: number;
  readonly vol1h_known: boolean;
  readonly vol1h_micro_usd: number;
  readonly vol24h_micro_usd: number;
  readonly lp_tier_enabled: boolean;
  readonly lp_count_known: boolean;
  readonly lp_wallet_count: number;
  readonly expected_allow: boolean;
  readonly expected_size_multiplier_bps: number;
  readonly expected_reason_code: number;
}

export interface VolAccelLpTierVerdict {
  readonly allow: boolean;
  readonly sizeMultiplierBps: number;
  readonly reasonCode: number;
}

export const LP_WALLET_SKIP_BELOW = 20;
export const LP_WALLET_REDUCED_BELOW = 50;
export const LP_WALLET_REDUCED_MULTIPLIER_BPS = 5000;
export const LP_WALLET_FULL_MULTIPLIER_BPS = 10000;

export function lpWalletTierOracle(
  enabled: boolean,
  known: boolean,
  count: number,
): VolAccelLpTierVerdict {
  if (!enabled || !known) {
    return { allow: true, sizeMultiplierBps: LP_WALLET_FULL_MULTIPLIER_BPS, reasonCode: 0 };
  }
  if (count < LP_WALLET_SKIP_BELOW) {
    return { allow: false, sizeMultiplierBps: 0, reasonCode: 2 };
  }
  if (count < LP_WALLET_REDUCED_BELOW) {
    return {
      allow: true,
      sizeMultiplierBps: LP_WALLET_REDUCED_MULTIPLIER_BPS,
      reasonCode: 3,
    };
  }
  return { allow: true, sizeMultiplierBps: LP_WALLET_FULL_MULTIPLIER_BPS, reasonCode: 0 };
}

export function volumeAccelOkOracle(
  minAccelBps: number,
  vol1hKnown: boolean,
  vol1hMicroUsd: number,
  vol24hMicroUsd: number,
): boolean {
  if (minAccelBps <= 0 || !vol1hKnown || vol24hMicroUsd <= 0) return true;
  const lhs = BigInt(vol1hMicroUsd) * 24n * 10_000n;
  const rhs = BigInt(minAccelBps) * BigInt(vol24hMicroUsd);
  return rhs <= lhs;
}

export function evaluateVolAccelLpTierOracle(
  input: Pick<
    VolAccelLpTierCase,
    | "min_accel_bps"
    | "vol1h_known"
    | "vol1h_micro_usd"
    | "vol24h_micro_usd"
    | "lp_tier_enabled"
    | "lp_count_known"
    | "lp_wallet_count"
  >,
): VolAccelLpTierVerdict {
  const tier = lpWalletTierOracle(
    input.lp_tier_enabled,
    input.lp_count_known,
    input.lp_wallet_count,
  );
  if (!tier.allow) return tier;
  if (
    volumeAccelOkOracle(
      input.min_accel_bps,
      input.vol1h_known,
      input.vol1h_micro_usd,
      input.vol24h_micro_usd,
    )
  ) {
    return tier;
  }
  return { allow: false, sizeMultiplierBps: LP_WALLET_FULL_MULTIPLIER_BPS, reasonCode: 1 };
}
