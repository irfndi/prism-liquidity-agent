// Generates the Blood parity fixture table for the settlement dyadic-probe kernel family
// (`native/blood/probe_kernels.blood`).
//
// Oracle: `engine/autonomous/settlement-execution.ts` — `settlementProbeChunk`,
// `settlementProbeRemainder`, `isUsableProbeChunk` and `SETTLEMENT_IMPACT_PROBE_DIVISORS`,
// the same functions the settlement sale walks when the full-size quote breaches the
// shortfall cap. The probed sizes are atomic token units; the TS side uses BigInt and the
// kernel takes u64, which is exact for any balance a wallet can hold.
//
// Regenerate with: bun run scripts/blood/gen-probe-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SETTLEMENT_IMPACT_PROBE_DIVISORS,
  isUsableProbeChunk,
  settlementProbeChunk,
  settlementProbeRemainder,
} from "../../engine/autonomous/settlement-execution.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/probe-cases.json",
);

interface CaseSpec {
  readonly name: string;
  readonly amount: bigint;
  readonly divisor: number;
  readonly previous: bigint;
}

const caseOf = (name: string, patch: Partial<CaseSpec>): CaseSpec => ({
  name,
  amount: 1_000n,
  divisor: 2,
  previous: 0n,
  ...patch,
});

function cases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const amounts = [
    0n,
    1n,
    2n,
    3n,
    7n,
    8n,
    9n,
    15n,
    16n,
    17n,
    1_000n,
    1_001n,
    1_000_000_000n,
    12_345_678_901_234n,
    1_000_000_000_000_000n,
  ];
  for (const amount of amounts) {
    for (const divisor of SETTLEMENT_IMPACT_PROBE_DIVISORS) {
      out.push(caseOf(`amount-${amount}-div-${divisor}`, { amount, divisor }));
    }
    out.push(caseOf(`amount-${amount}-div-1`, { amount, divisor: 1 }));
    out.push(
      caseOf(`amount-${amount}-repeat-previous`, {
        amount,
        divisor: 2,
        previous: amount / 2n,
      }),
    );
  }
  out.push(caseOf("useful-previous-unrelated", { amount: 1_000n, previous: 999n }));
  return out;
}

export function buildFixture() {
  return cases().map((c) => {
    const chunk = settlementProbeChunk(c.amount, c.divisor);
    const chunks = SETTLEMENT_IMPACT_PROBE_DIVISORS.map((d) =>
      settlementProbeChunk(c.amount, d),
    ).filter((probe) => isUsableProbeChunk(probe, c.amount, 0n));
    return {
      name: c.name,
      amount: Number(c.amount),
      divisor: c.divisor,
      previous: Number(c.previous),
      expectedChunk: Number(chunk),
      expectedRemainder: Number(settlementProbeRemainder(c.amount, chunk)),
      expectedUsable: isUsableProbeChunk(chunk, c.amount, c.previous),
      expectedChunks: chunks.map((probe) => Number(probe)),
    };
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
