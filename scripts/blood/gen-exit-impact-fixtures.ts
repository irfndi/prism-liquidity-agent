// Generates the Blood parity fixture table for the exit-impact entry-gate kernel
// (`native/blood/exit_impact_kernels.blood`).
//
// Oracle: the frozen `scripts/blood/oracle-exit-impact.ts` copy — `exitImpactLegsFixedUsd`
// (the 1e-12 USD quantization) and `exceedsExitImpactFixedUsd` (the integer-exact BigInt
// guard retired from production when the family became Blood primary). The kernel takes those
// quantized legs as u64 integers, so the fixture stores the production-quantized legs and the
// frozen verdict for each case.
//
// Regenerate with: bun run scripts/blood/gen-exit-impact-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { exceedsExitImpactFixedUsd, exitImpactLegsFixedUsd } from "./oracle-exit-impact.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/exit-impact-cases.json",
);

interface CaseSpec {
  readonly name: string;
  readonly quotedOutputAtomic: number;
  readonly buyDecimals: number;
  readonly buyPriceUsd: number;
  readonly spotValueUsd: number;
  readonly maxBps: number;
}

/** Spot/quoted USD values as atomic units at 12 decimals and price 1. */
const caseOf = (name: string, spotUsd: number, quotedUsd: number, maxBps: number): CaseSpec => ({
  name,
  quotedOutputAtomic: Math.round(quotedUsd * 1e12),
  buyDecimals: 12,
  buyPriceUsd: 1,
  spotValueUsd: spotUsd,
  maxBps,
});

function cases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  // 2026-12-14 WEIGHTS field vector: $29.73 spot quoted $25.06 (15.7% impact) at the 5% cap.
  out.push({
    name: "field-weights-15.7pct-500bps",
    quotedOutputAtomic: 25_060_000,
    buyDecimals: 6,
    buyPriceUsd: 1,
    spotValueUsd: 29.73,
    maxBps: 500,
  });
  // Boundary sweep around the cap: exactly at the cap never blocks (strictly above only).
  // Spots stay within the kernel's u64 domain (spot_fixed * 10000 < u64::MAX ≈ $1,844).
  for (const maxBps of [0, 1, 500, 1_000, 10_000]) {
    for (const spot of [1, 30, 100, 1_000]) {
      const spotFixed = Math.round(spot * 1e12);
      const atCap = spotFixed - Math.floor((spotFixed * maxBps) / 10_000);
      for (const delta of [-1, 0, 1]) {
        const quotedFixed = atCap + delta;
        if (quotedFixed < 0) continue;
        out.push(
          caseOf(
            `spot-${spot}-quoted-fixed-${quotedFixed}-max-${maxBps}`,
            spot,
            quotedFixed / 1e12,
            maxBps,
          ),
        );
      }
    }
  }
  // Prefix probes of the field sale (half, quarter, eighth).
  out.push(caseOf("field-prefix-half", 15, 12.53, 500));
  out.push(caseOf("field-prefix-quarter", 7.5, 6.4, 500));
  out.push(caseOf("field-prefix-eighth", 3.75, 3.3, 500));
  // Premiums and degenerate legs never block.
  out.push(caseOf("premium-quoted-above-spot", 30, 31, 0));
  out.push(caseOf("premium-quoted-equal-spot", 30, 30, 10_000));
  out.push(caseOf("quoted-zero-full-impact", 30, 0, 500));
  out.push(caseOf("zero-spot-zero-amount", 0, 0, 500));
  out.push({
    name: "unpriceable-buy-price",
    quotedOutputAtomic: 25_000_000,
    buyDecimals: 6,
    buyPriceUsd: 0,
    spotValueUsd: 30,
    maxBps: 500,
  });
  out.push({
    name: "unpriceable-spot",
    quotedOutputAtomic: 25_000_000,
    buyDecimals: 6,
    buyPriceUsd: 1,
    spotValueUsd: 0,
    maxBps: 500,
  });
  // Seeded random sweep across caps, decimals and prices (inside the u64 domain).
  let state = 0x0517_eed5;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
  const caps = [0, 1, 25, 50, 100, 250, 500, 1_000, 2_500, 10_000];
  const decimals = [6, 8, 9];
  for (let i = 0; i < 160; i += 1) {
    const maxBps = caps[i % caps.length] ?? 500;
    const spotValueUsd = 1 + rand() * 999;
    const buyPriceUsd = 0.001 + rand() * 199.999;
    const buyDecimals = decimals[Math.floor(rand() * decimals.length)] ?? 9;
    const quotedUsd = spotValueUsd * rand() * 1.1;
    const quotedOutputAtomic = Math.round((quotedUsd / buyPriceUsd) * 10 ** buyDecimals);
    out.push({
      name: `seeded-${i}-max-${maxBps}`,
      quotedOutputAtomic,
      buyDecimals,
      buyPriceUsd,
      spotValueUsd,
      maxBps,
    });
  }
  return out;
}

export function buildFixture() {
  return cases().map((c) => {
    const input = {
      quotedOutputAtomic: BigInt(c.quotedOutputAtomic),
      buyDecimals: c.buyDecimals,
      buyPriceUsd: c.buyPriceUsd,
      spotValueUsd: c.spotValueUsd,
    };
    const legs = exitImpactLegsFixedUsd(input);
    const expectedBlocked = exceedsExitImpactFixedUsd({
      ...input,
      maxPct: c.maxBps / 10_000,
      enabled: true,
    });
    // Unpriceable legs map to the kernel's zero sentinel (spot 0 never blocks).
    const priced = legs.spot !== null && legs.quoted !== null;
    return {
      name: c.name,
      quoted_output_atomic: c.quotedOutputAtomic,
      buy_decimals: c.buyDecimals,
      buy_price_usd: c.buyPriceUsd,
      spot_value_usd: c.spotValueUsd,
      max_bps: c.maxBps,
      spot_fixed: priced ? Number(legs.spot) : 0,
      quoted_fixed: priced ? Number(legs.quoted) : 0,
      expectedBlocked,
    };
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
