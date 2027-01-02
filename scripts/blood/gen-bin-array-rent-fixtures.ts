// Generates the Blood parity fixture table for the hard pre-entry
// new-bin-array rent abort (`native/blood/bin_array_rent_kernels.blood`,
// family `bin-array-rent`).
//
// Oracle: `scripts/blood/oracle-bin-array-rent.ts`, the integer twin of
// `engine/entry-bin-array-rent.ts`. Expected values are recomputed on each
// parity run. Deterministic: the seeded rows come from a fixed PRNG, so
// regeneration is byte-for-byte.
//
// Regenerate with: bun run scripts/blood/gen-bin-array-rent-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectedOfRow, type BinArrayRentFixtureRow } from "./oracle-bin-array-rent.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/bin-array-rent-cases.json",
);

function row(spec: {
  readonly name: string;
  readonly enabled?: boolean;
  readonly new_bin_array_count: number;
}): BinArrayRentFixtureRow {
  const enabled = spec.enabled ?? true;
  const expected = expectedOfRow({ enabled, new_bin_array_count: spec.new_bin_array_count });
  return {
    name: spec.name,
    enabled,
    new_bin_array_count: spec.new_bin_array_count,
    expected_abort: expected.abort,
    expected_rent_lamports: expected.rentLamports,
  };
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function namedRows(): BinArrayRentFixtureRow[] {
  return [
    row({ name: "existing-arrays-no-new", new_bin_array_count: 0 }),
    row({ name: "one-new-array-aborts", new_bin_array_count: 1 }),
    row({ name: "two-new-arrays-abort", new_bin_array_count: 2 }),
    row({ name: "range-spanning-two-arrays", new_bin_array_count: 2 }),
    row({ name: "disabled-zero-remains-quiet", enabled: false, new_bin_array_count: 0 }),
    row({ name: "disabled-one-does-not-abort", enabled: false, new_bin_array_count: 1 }),
    row({ name: "disabled-two-does-not-abort", enabled: false, new_bin_array_count: 2 }),
    row({ name: "supported-cap-eight", new_bin_array_count: 8 }),
    row({ name: "supported-cap-eight-disabled", enabled: false, new_bin_array_count: 8 }),
  ];
}

function seededRows(): BinArrayRentFixtureRow[] {
  const rand = seeded(0xb1a2c3d4);
  const rows: BinArrayRentFixtureRow[] = [];
  for (let i = 0; i < 48; i += 1) {
    const count = Math.floor(rand() * 9); // 0..8 (the host span cap)
    const enabled = rand() >= 0.25;
    rows.push(
      row({
        name: `seeded-${String(i).padStart(2, "0")}`,
        enabled,
        new_bin_array_count: count,
      }),
    );
  }
  return rows;
}

const cases = [...namedRows(), ...seededRows()];
writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases }, null, 2)}\n`);
process.stdout.write(`wrote ${cases.length} cases to ${FIXTURE_PATH}\n`);
