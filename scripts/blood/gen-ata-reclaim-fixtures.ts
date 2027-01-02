// Generates the Blood parity fixture table for the guarded sub-dust burn
// family (`native/blood/ata_reclaim_kernels.blood`).
//
// Oracle: `scripts/blood/oracle-ata-reclaim.ts`, which recomputes every row
// from `evaluateAtaDustBurnVerdict` in `engine/ata-dust-burn.ts`. Deterministic:
// seeded rows come from a fixed PRNG, so regeneration is byte-for-byte.
//
// Regenerate with: bun run scripts/blood/gen-ata-reclaim-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectedOfRow, type AtaReclaimFixtureRow } from "./oracle-ata-reclaim.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/ata-reclaim-cases.json",
);

const MAX_SOL = 500_000;
const MAX_USD = 30_000;

interface CaseInput {
  readonly name: string;
  readonly enabled?: boolean;
  readonly valuation_known?: boolean;
  readonly dust_lamports?: number;
  readonly max_dust_lamports?: number;
  readonly dust_usd_micros?: number;
  readonly max_dust_usd_micros?: number;
  readonly is_major?: boolean;
  readonly is_frozen?: boolean;
  readonly token2022_safe?: boolean;
  readonly in_open_position?: boolean;
  readonly in_active_settlement?: boolean;
  readonly in_pending_fee_conversion?: boolean;
  readonly is_bot_managed?: boolean;
}

// oxlint-disable-next-line complexity -- explicit default-per-field fixture projection.
function row(spec: CaseInput): AtaReclaimFixtureRow {
  const candidate: AtaReclaimFixtureRow = {
    name: spec.name,
    enabled: spec.enabled ?? true,
    valuation_known: spec.valuation_known ?? true,
    dust_lamports: spec.dust_lamports ?? 1_000,
    max_dust_lamports: spec.max_dust_lamports ?? MAX_SOL,
    dust_usd_micros: spec.dust_usd_micros ?? 10_000,
    max_dust_usd_micros: spec.max_dust_usd_micros ?? MAX_USD,
    is_major: spec.is_major ?? false,
    is_frozen: spec.is_frozen ?? false,
    token2022_safe: spec.token2022_safe ?? true,
    in_open_position: spec.in_open_position ?? false,
    in_active_settlement: spec.in_active_settlement ?? false,
    in_pending_fee_conversion: spec.in_pending_fee_conversion ?? false,
    is_bot_managed: spec.is_bot_managed ?? true,
    expected_allowed: false,
    expected_code: 0,
  };
  const expected = expectedOfRow(candidate);
  return { ...candidate, expected_allowed: expected.allowed, expected_code: expected.code };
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

function namedRows(): AtaReclaimFixtureRow[] {
  const dustCases: AtaReclaimFixtureRow[] = [
    row({
      name: "allow-exact-sol-and-usd-ceilings",
      dust_lamports: MAX_SOL,
      dust_usd_micros: MAX_USD,
    }),
    row({ name: "allow-zero-balance-value" }),
    row({ name: "refuse-not-opted-in", enabled: false }),
    row({ name: "refuse-valuation-unknown", valuation_known: false }),
    row({ name: "refuse-major-mint", is_major: true }),
    row({ name: "refuse-frozen-account", is_frozen: true }),
    row({ name: "refuse-token2022-unsafe", token2022_safe: false }),
    row({ name: "refuse-open-position", in_open_position: true }),
    row({ name: "refuse-active-settlement", in_active_settlement: true }),
    row({ name: "refuse-pending-fee-conversion", in_pending_fee_conversion: true }),
    row({ name: "refuse-unknown-provenance", is_bot_managed: false }),
    row({ name: "refuse-one-lamport-over-sol", dust_lamports: MAX_SOL + 1 }),
    row({ name: "refuse-one-micro-over-usd", dust_usd_micros: MAX_USD + 1 }),
    row({
      name: "disabled-wins-over-every-violation",
      enabled: false,
      valuation_known: false,
      is_major: true,
      is_frozen: true,
      token2022_safe: false,
      in_open_position: true,
      in_active_settlement: true,
      in_pending_fee_conversion: true,
      is_bot_managed: false,
      dust_lamports: MAX_SOL + 1,
      dust_usd_micros: MAX_USD + 1,
    }),
    row({
      name: "unknown-valuation-wins-over-major",
      valuation_known: false,
      is_major: true,
    }),
    row({ name: "major-wins-over-frozen", is_major: true, is_frozen: true }),
    row({ name: "frozen-wins-over-token2022", is_frozen: true, token2022_safe: false }),
    row({
      name: "token2022-wins-over-open-position",
      token2022_safe: false,
      in_open_position: true,
    }),
    row({
      name: "open-position-wins-over-settlement",
      in_open_position: true,
      in_active_settlement: true,
    }),
    row({
      name: "settlement-wins-over-fee-conversion",
      in_active_settlement: true,
      in_pending_fee_conversion: true,
    }),
    row({
      name: "fee-conversion-wins-over-provenance",
      in_pending_fee_conversion: true,
      is_bot_managed: false,
    }),
    row({
      name: "provenance-wins-over-sol-ceiling",
      is_bot_managed: false,
      dust_lamports: MAX_SOL + 1,
    }),
    row({
      name: "sol-ceiling-wins-over-usd-ceiling",
      dust_lamports: MAX_SOL + 1,
      dust_usd_micros: MAX_USD + 1,
    }),
  ];
  return dustCases;
}

function seededRows(): AtaReclaimFixtureRow[] {
  const rand = seeded(0xa7a);
  const rows: AtaReclaimFixtureRow[] = [];
  for (let i = 0; i < 60; i += 1) {
    const flag = (probability: number): boolean => rand() < probability;
    rows.push(
      row({
        name: `seeded-${i}`,
        enabled: flag(0.85),
        valuation_known: flag(0.85),
        dust_lamports: Math.floor(rand() * (MAX_SOL * 3)),
        dust_usd_micros: Math.floor(rand() * (MAX_USD * 3)),
        is_major: flag(0.1),
        is_frozen: flag(0.1),
        token2022_safe: flag(0.85),
        in_open_position: flag(0.1),
        in_active_settlement: flag(0.1),
        in_pending_fee_conversion: flag(0.1),
        is_bot_managed: flag(0.8),
      }),
    );
  }
  return rows;
}

const rows = [...namedRows(), ...seededRows()];

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
process.stdout.write(`ata-reclaim fixture: ${rows.length} rows\n`);
