// Generates the Blood parity fixture table for the `vol-accel-lp-tier` kernel
// family (`native/blood/vol_accel_lp_tier_kernels.blood`).
//
// Oracle: the frozen integer rules in `scripts/blood/oracle-vol-accel-lp-tier.ts`.
// Regenerate with: bun run scripts/blood/gen-vol-accel-lp-tier-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateVolAccelLpTierOracle,
  type VolAccelLpTierCase,
} from "./oracle-vol-accel-lp-tier.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/vol-accel-lp-tier-cases.json",
);

/** $2,400 over 24h: the average hourly pace is $100 (100,000,000 micro-USD). */
const VOL24H_MICRO = 2_400_000_000;
const AVG_HOURLY_MICRO = 100_000_000;
const ACCEL_1X_BPS = 10_000;

type CaseInput = Omit<
  VolAccelLpTierCase,
  "name" | "expected_allow" | "expected_size_multiplier_bps" | "expected_reason_code"
>;

function row(name: string, input: CaseInput): VolAccelLpTierCase {
  const expected = evaluateVolAccelLpTierOracle(input);
  return {
    ...input,
    name,
    expected_allow: expected.allow,
    expected_size_multiplier_bps: expected.sizeMultiplierBps,
    expected_reason_code: expected.reasonCode,
  };
}

function base(overrides: Partial<CaseInput> = {}): CaseInput {
  return {
    min_accel_bps: 0,
    vol1h_known: true,
    vol1h_micro_usd: AVG_HOURLY_MICRO,
    vol24h_micro_usd: VOL24H_MICRO,
    lp_tier_enabled: false,
    lp_count_known: true,
    lp_wallet_count: 75,
    ...overrides,
  };
}

function cases(): VolAccelLpTierCase[] {
  return [
    // Default-off inertness.
    row("default-off-full-size", base()),
    row("default-off-unknown-volume", base({ vol1h_known: false, vol1h_micro_usd: 0 })),
    row("default-off-unknown-lp", base({ lp_count_known: false, lp_wallet_count: 5 })),
    row(
      "accel-off-tier-on-low-lp-still-skips",
      base({ lp_tier_enabled: true, lp_wallet_count: 10 }),
    ),

    // Volume acceleration fail-open paths.
    row(
      "accel-on-unknown-1h-allows",
      base({ min_accel_bps: ACCEL_1X_BPS, vol1h_known: false, vol1h_micro_usd: 0 }),
    ),
    row(
      "accel-on-zero-24h-base-allows",
      base({ min_accel_bps: ACCEL_1X_BPS, vol1h_micro_usd: 0, vol24h_micro_usd: 0 }),
    ),
    row(
      "accel-on-zero-24h-base-positive-1h-allows",
      base({ min_accel_bps: ACCEL_1X_BPS, vol1h_micro_usd: 999, vol24h_micro_usd: 0 }),
    ),

    // Exact 1.0x boundary.
    row("accel-1x-at-floor", base({ min_accel_bps: ACCEL_1X_BPS })),
    row(
      "accel-1x-above-by-1-micro",
      base({ min_accel_bps: ACCEL_1X_BPS, vol1h_micro_usd: AVG_HOURLY_MICRO + 1 }),
    ),
    row(
      "accel-1x-below-by-1-micro",
      base({ min_accel_bps: ACCEL_1X_BPS, vol1h_micro_usd: AVG_HOURLY_MICRO - 1 }),
    ),
    row("accel-1x-zero-1h-rejects", base({ min_accel_bps: ACCEL_1X_BPS, vol1h_micro_usd: 0 })),

    // Other ratios: 0.5x, 2x, 3x.
    row("accel-half-x-at-floor", base({ min_accel_bps: 5_000, vol1h_micro_usd: 50_000_000 })),
    row(
      "accel-half-x-below-by-1-micro",
      base({ min_accel_bps: 5_000, vol1h_micro_usd: 49_999_999 }),
    ),
    row("accel-2x-at-floor", base({ min_accel_bps: 20_000, vol1h_micro_usd: 200_000_000 })),
    row("accel-2x-below-by-1-micro", base({ min_accel_bps: 20_000, vol1h_micro_usd: 199_999_999 })),
    row("accel-3x-at-floor", base({ min_accel_bps: 30_000, vol1h_micro_usd: 300_000_000 })),
    row(
      "accel-small-pool-floor",
      base({
        min_accel_bps: ACCEL_1X_BPS,
        vol1h_micro_usd: 1_000,
        vol24h_micro_usd: 24_000,
      }),
    ),
    row(
      "accel-small-pool-below-floor",
      base({
        min_accel_bps: ACCEL_1X_BPS,
        vol1h_micro_usd: 999,
        vol24h_micro_usd: 24_000,
      }),
    ),

    // LP-wallet tier exactness.
    row("lp-skip-at-zero", base({ lp_tier_enabled: true, lp_wallet_count: 0 })),
    row("lp-skip-at-one", base({ lp_tier_enabled: true, lp_wallet_count: 1 })),
    row("lp-skip-at-19", base({ lp_tier_enabled: true, lp_wallet_count: 19 })),
    row("lp-reduced-at-20", base({ lp_tier_enabled: true, lp_wallet_count: 20 })),
    row("lp-reduced-at-21", base({ lp_tier_enabled: true, lp_wallet_count: 21 })),
    row("lp-reduced-at-49", base({ lp_tier_enabled: true, lp_wallet_count: 49 })),
    row("lp-full-at-50", base({ lp_tier_enabled: true, lp_wallet_count: 50 })),
    row("lp-full-at-75", base({ lp_tier_enabled: true, lp_wallet_count: 75 })),
    row("lp-full-at-3000", base({ lp_tier_enabled: true, lp_wallet_count: 3_000 })),
    row(
      "lp-unknown-count-never-skips",
      base({ lp_tier_enabled: true, lp_count_known: false, lp_wallet_count: 0 }),
    ),
    row("lp-tier-off-low-count-inert", base({ lp_wallet_count: 3 })),

    // Combined volume + tier ordering.
    row(
      "combined-reduced-and-accel-pass",
      base({ min_accel_bps: ACCEL_1X_BPS, lp_tier_enabled: true, lp_wallet_count: 30 }),
    ),
    row(
      "combined-reduced-and-accel-reject",
      base({
        min_accel_bps: ACCEL_1X_BPS,
        vol1h_micro_usd: AVG_HOURLY_MICRO - 1,
        lp_tier_enabled: true,
        lp_wallet_count: 30,
      }),
    ),
    row(
      "combined-skip-and-accel-reject-tier-first",
      base({
        min_accel_bps: ACCEL_1X_BPS,
        vol1h_micro_usd: 0,
        lp_tier_enabled: true,
        lp_wallet_count: 10,
      }),
    ),
    row(
      "combined-skip-and-accel-pass-tier-skip",
      base({ min_accel_bps: ACCEL_1X_BPS, lp_tier_enabled: true, lp_wallet_count: 10 }),
    ),
    row(
      "combined-skip-with-unknown-volume-tier-wins",
      base({
        min_accel_bps: ACCEL_1X_BPS,
        vol1h_known: false,
        vol1h_micro_usd: 0,
        lp_tier_enabled: true,
        lp_wallet_count: 5,
      }),
    ),

    // Wide (128-bit) cross-multiplication. Every value stays a safe JSON
    // integer; the PRODUCTS overflow u64 (the left operand by ×240000, the
    // right by ×minAccelBps), which is exactly what the wide path covers.
    row(
      "wide-1h-volume-overflows-u64-allows",
      base({
        min_accel_bps: ACCEL_1X_BPS,
        vol1h_micro_usd: Number.MAX_SAFE_INTEGER,
        vol24h_micro_usd: 1,
      }),
    ),
    row(
      "wide-24h-rhs-overflows-u64-rejects",
      base({
        min_accel_bps: 200_000,
        vol1h_micro_usd: 0,
        vol24h_micro_usd: Number.MAX_SAFE_INTEGER,
      }),
    ),
  ];
}

const payload = { cases: cases() };
writeFileSync(FIXTURE_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
process.stdout.write(
  `vol-accel-lp-tier fixtures: ${payload.cases.length} cases -> native/blood/fixtures/vol-accel-lp-tier-cases.json\n`,
);
