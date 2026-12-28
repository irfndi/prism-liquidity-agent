// Generates the Blood parity fixture table for the settlement sale-impact guard kernel
// (`native/blood/shortfall_kernels.blood`).
//
// Oracle: the frozen integer predicate (Lean `settlement_shortfall_blocks` /
// `native/blood/shortfall_kernels.blood`; the TypeScript `settlementShortfallBlocks`
// predicate was retired in Phase 4 batch 9) and `settlementLegsFixedUsd` (the 1e-12 USD
// quantization it compares). The kernel takes those quantized legs as u64 integers, so the
// fixture stores the production-quantized legs and the frozen verdict for each case.
//
// Regenerate with: bun run scripts/blood/gen-shortfall-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { settlementLegsFixedUsd } from "../../engine/autonomous/settlement-execution.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/settlement-shortfall-cases.json",
);

interface CaseSpec {
  readonly name: string;
  readonly amountAtomic: number;
  readonly decimals: number;
  readonly inputPriceUsd: number;
  readonly outAmountAtomic: number;
  readonly solPriceUsd: number;
  readonly maxBps: number;
}

/** Both prices 1 and 6/9 decimals so atomic amounts encode exact USD values. */
const caseOf = (name: string, spotUsd: number, quotedUsd: number, maxBps: number): CaseSpec => ({
  name,
  amountAtomic: Math.round(spotUsd * 1e6),
  decimals: 6,
  inputPriceUsd: 1,
  outAmountAtomic: Math.round(quotedUsd * 1e9),
  solPriceUsd: 1,
  maxBps,
});

function cases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  // 2026-12-14 WEIGHTS field vector: $30 spot quoted $25.06 (15.7% shortfall) at the 5% cap.
  out.push({
    name: "field-weights-15.7pct-500bps",
    amountAtomic: 1_000_000_000,
    decimals: 6,
    inputPriceUsd: 0.03,
    outAmountAtomic: 250_600_000,
    solPriceUsd: 100,
    maxBps: 500,
  });
  // Boundary sweep around the cap: exactly at the cap never blocks (strictly above only).
  // Spots stay within the kernel's u64 domain (spot_fixed * 10000 < u64::MAX ≈ $1,844).
  for (const maxBps of [0, 1, 500, 1_000, 10_000]) {
    for (const spot of [1, 30, 100, 1_000]) {
      const atCap = Math.floor((spot * maxBps) / 10_000);
      for (const delta of [-1, 0, 1]) {
        const quoted = spot - atCap + delta;
        if (quoted < 0) continue;
        out.push(caseOf(`spot-${spot}-quoted-${quoted}-max-${maxBps}`, spot, quoted, maxBps));
      }
    }
  }
  // Prefix probes of the field sale (half, quarter, eighth): the smaller chunks raise the
  // quoted/spots ratio back toward the cap.
  out.push(caseOf("field-prefix-half", 15, 12.53, 500));
  out.push(caseOf("field-prefix-quarter", 7.5, 6.4, 500));
  out.push(caseOf("field-prefix-eighth", 3.75, 3.3, 500));
  // Premiums and degenerate legs never block.
  out.push(caseOf("premium-quoted-above-spot", 30, 31, 0));
  out.push(caseOf("premium-quoted-equal-spot", 30, 30, 10_000));
  out.push(caseOf("quoted-zero-full-shortfall", 30, 0, 500));
  out.push(caseOf("zero-spot-zero-amount", 0, 0, 500));
  out.push({
    name: "unpriceable-sol-price",
    amountAtomic: 30_000_000,
    decimals: 6,
    inputPriceUsd: 1,
    outAmountAtomic: 25_000_000_000,
    solPriceUsd: 0,
    maxBps: 500,
  });
  out.push({
    name: "unpriceable-token-price",
    amountAtomic: 30_000_000,
    decimals: 6,
    inputPriceUsd: 0,
    outAmountAtomic: 25_000_000_000,
    solPriceUsd: 1,
    maxBps: 500,
  });
  return out;
}

export function buildFixture() {
  return cases().map((c) => {
    const input = {
      amountAtomic: BigInt(c.amountAtomic),
      decimals: c.decimals,
      inputPriceUsd: c.inputPriceUsd,
      outAmountAtomic: BigInt(c.outAmountAtomic),
      solPriceUsd: c.solPriceUsd,
    };
    const legs = settlementLegsFixedUsd(input);
    // Unpriceable legs map to the kernel's zero sentinel (spot 0 never blocks).
    const priced = legs.spot !== null && legs.quoted !== null;
    const spotFixed = priced ? Number(legs.spot) : 0;
    const quotedFixed = priced ? Number(legs.quoted) : 0;
    const expectedBlocked =
      spotFixed !== 0 &&
      quotedFixed < spotFixed &&
      BigInt(c.maxBps) * BigInt(spotFixed) < BigInt(spotFixed - quotedFixed) * 10_000n;
    return {
      name: c.name,
      amount_atomic: c.amountAtomic,
      decimals: c.decimals,
      input_price_usd: c.inputPriceUsd,
      out_amount_atomic: c.outAmountAtomic,
      sol_price_usd: c.solPriceUsd,
      max_bps: c.maxBps,
      spot_fixed: spotFixed,
      quoted_fixed: quotedFixed,
      expectedBlocked,
    };
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
