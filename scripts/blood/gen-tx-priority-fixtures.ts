// Generates the Blood parity fixture table for the transaction priority-fee
// kernels (`native/blood/tx_priority_kernels.blood`).
//
// Frozen oracle: the `tx-priority` family is Blood-primary and the TypeScript
// twin `cappedPriorityFeeMicroLamports` was retired (Phase 4 batch 12). The
// committed fixture is the frozen contract; this generator keeps the
// fixture-authoring BigInt copy of the price clamp and the paired worst-case
// fee `floor(computeUnitLimit * price / 1e6)`, checked against the cap.
//
// Regenerate with: bun run scripts/blood/gen-tx-priority-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
/** Frozen fixture-authoring copy of the retired priority-fee clamp. */
function frozenPriorityFeeMicroLamports(
  cuLimit: number,
  maxFee: number,
  requested: number,
): number {
  if (cuLimit <= 0) return 0;
  const allowed = (BigInt(maxFee) * 1_000_000n) / BigInt(cuLimit);
  const requestedBig = BigInt(requested);
  return Number(requestedBig < allowed ? requestedBig : allowed);
}

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/tx-priority-cases.json",
);

interface PriorityRow {
  readonly name: string;
  readonly cu_limit: number;
  readonly max_fee: number;
  readonly requested: number;
  readonly expected_micro_lamports: number;
  readonly expected_lamports: number;
}

const rows: PriorityRow[] = [];
const seen = new Set<string>();

function addRow(name: string, cuLimit: number, maxFee: number, requested: number): void {
  const key = `${cuLimit}|${maxFee}|${requested}`;
  if (seen.has(key)) return;
  seen.add(key);
  const micro = frozenPriorityFeeMicroLamports(cuLimit, maxFee, requested);
  const lamports = Number((BigInt(cuLimit) * BigInt(micro)) / 1_000_000n);
  if (BigInt(lamports) > BigInt(maxFee)) {
    throw new Error(`worst-case fee ${lamports} exceeds cap ${maxFee} for ${name}`);
  }
  rows.push({
    name,
    cu_limit: cuLimit,
    max_fee: maxFee,
    requested,
    expected_micro_lamports: micro,
    expected_lamports: lamports,
  });
}

const CU = [0, 1, 5, 1_000, 100_000, 200_000, 1_400_000];
const MAX_FEE = [0, 1, 100, 100_000, 1_000_000_000];
const REQUESTS = [0, 1, 5, 4_000, 10_000, 71_428, 1_000_000, 10_000_000];

for (const cu of CU) {
  for (const maxFee of MAX_FEE) {
    for (const requested of REQUESTS) {
      addRow(`grid-cu-${cu}-max-${maxFee}-req-${requested}`, cu, maxFee, requested);
    }
  }
}

for (const cu of [1, 5, 1_000, 100_000, 200_000, 1_400_000]) {
  for (const maxFee of [1, 100, 100_000, 1_000_000_000]) {
    const allowed = Number((BigInt(maxFee) * 1_000_000n) / BigInt(cu));
    for (const delta of [-1, 0, 1]) {
      const requested = allowed + delta;
      if (requested < 0) continue;
      addRow(`cap-cu-${cu}-max-${maxFee}-req-${requested}`, cu, maxFee, requested);
    }
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const random = mulberry32(0x517cc1b7);
for (let index = 0; index < 160; index += 1) {
  const cuLimit = 1 + Math.floor(random() * 1_400_000);
  const maxFee = Math.floor(random() * 1_000_000_000);
  const requested = Math.floor(random() * 100_000_000);
  addRow(`seeded-${index}`, cuLimit, maxFee, requested);
}

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`, "utf8");
process.stdout.write(`tx-priority fixtures: ${rows.length} rows\n`);
