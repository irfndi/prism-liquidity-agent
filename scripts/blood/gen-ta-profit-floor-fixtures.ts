// Generates the Blood parity fixture table for the TA-exhaustion relative
// profit-floor kernels (`native/blood/ta_profit_floor_kernels.blood`).
//
// Oracle (frozen fixture-authoring copy of the retired TS twin, Phase 4
// batch 19): `frozenTaExhaustionEffectiveMinNetUsd` /
// `frozenTaExhaustionPnlGateSatisfied` in
// `scripts/blood/oracle-ta-profit-floor.ts`.
//
// Expected values are the TS oracle's effective minimum (projected to cents
// via Math.round(usd * 100), matching the Lean `round_div` parity harness) and
// the gate verdict. `scripts/blood/parity-ta-profit-floor.ts` recomputes every
// expected value on each gate run (staleness check) and diffs the Blood output.
//
// Regenerate with: bun run scripts/blood/gen-ta-profit-floor-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  frozenTaExhaustionEffectiveMinNetUsd,
  frozenTaExhaustionPnlGateSatisfied,
} from "./oracle-ta-profit-floor.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/ta-profit-floor-cases.json",
);

interface TaFloorRow {
  readonly name: string;
  readonly deployed_cents: number;
  readonly min_net_usd_cents: number;
  readonly min_net_bps: number;
  readonly expected_min_net_pct_cents: number;
  readonly expected_effective_min_net_cents: number;
}

interface TaGateRow {
  readonly name: string;
  readonly known: boolean;
  readonly net_neg: boolean;
  readonly net_mag_cents: number;
  readonly deployed_cents: number;
  readonly min_net_usd_cents: number;
  readonly min_net_bps: number;
  readonly expected_passes: boolean;
}

const floor: TaFloorRow[] = [];
const gate: TaGateRow[] = [];

function effectiveUsd(deployedCents: number, minNetUsdCents: number, minNetBps: number): number {
  return frozenTaExhaustionEffectiveMinNetUsd(
    { minNetUsd: minNetUsdCents / 100, minNetPct: minNetBps / 10_000 },
    deployedCents / 100,
  );
}

function addFloor(
  name: string,
  deployedCents: number,
  minNetUsdCents: number,
  minNetBps: number,
): void {
  const pctUsd = frozenTaExhaustionEffectiveMinNetUsd(
    { minNetUsd: 0, minNetPct: minNetBps / 10_000 },
    deployedCents / 100,
  );
  const effective = effectiveUsd(deployedCents, minNetUsdCents, minNetBps);
  floor.push({
    name,
    deployed_cents: deployedCents,
    min_net_usd_cents: minNetUsdCents,
    min_net_bps: minNetBps,
    expected_min_net_pct_cents: Math.round(pctUsd * 100),
    expected_effective_min_net_cents: Math.round(effective * 100),
  });
}

function addGate(
  name: string,
  known: boolean,
  netNeg: boolean,
  netMagCents: number,
  deployedCents: number,
  minNetUsdCents: number,
  minNetBps: number,
): void {
  const effective = effectiveUsd(deployedCents, minNetUsdCents, minNetBps);
  const netUsd = known ? (netNeg ? -(netMagCents / 100) : netMagCents / 100) : Number.NaN;
  gate.push({
    name,
    known,
    net_neg: netNeg,
    net_mag_cents: netMagCents,
    deployed_cents: deployedCents,
    min_net_usd_cents: minNetUsdCents,
    min_net_bps: minNetBps,
    expected_passes: frozenTaExhaustionPnlGateSatisfied(netUsd, effective),
  });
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

// ─── Lean concrete pins (`ta_min_net_pct_cents` / `ta_effective_min_net_cents`) ──

addFloor("lean-50usd-at-1pct", 5_000, 0, 100);
addFloor("lean-1000usd-at-1pct", 100_000, 0, 100);
addFloor("lean-usd-floor-wins", 5_000, 200, 100);
addFloor("lean-pct-floor-wins", 100_000, 200, 100);
addFloor("lean-bps-zero-disables", 5_000, 0, 0);
addFloor("lean-zero-deployed", 0, 0, 100);
addFloor("lean-half-cent-rounds-up", 50, 0, 100);
addFloor("lean-max-bps-50pct", 100_000, 0, 5_000);
addFloor("lean-odd-cent-rounds-to-nearest", 12_345, 0, 100);
addFloor("lean-below-half-cent-rounds-down", 49, 0, 100);

addGate("lean-50usd-15c-blocked", true, false, 15, 5_000, 0, 100);
addGate("lean-50usd-65c-admitted", true, false, 65, 5_000, 0, 100);
addGate("lean-50usd-at-50c-boundary-admitted", true, false, 50, 5_000, 0, 100);
addGate("lean-50usd-49c-blocked", true, false, 49, 5_000, 0, 100);
addGate("lean-losing-blocked", true, true, 100, 5_000, 0, 100);
addGate("lean-unknown-blocked", false, false, 100_000, 5_000, 0, 100);
addGate("lean-zero-net-zero-floor-admitted", true, false, 0, 0, 0, 0);
addGate("lean-usd-floor-blocks-below", true, false, 65, 5_000, 100, 100);

// ─── Floor grid ─────────────────────────────────────────────────────────────

const deployedGrid = [
  0, 1, 2, 50, 99, 100, 101, 999, 1_000, 5_000, 12_345, 100_000, 1_000_000,
] as const;
const minNetUsdGrid = [0, 1, 50, 200, 1_000] as const;
const minNetBpsGrid = [0, 1, 5, 10, 50, 100, 101, 250, 500, 1_000, 5_000] as const;

for (const deployedCents of deployedGrid) {
  for (const minNetUsdCents of minNetUsdGrid) {
    for (const minNetBps of minNetBpsGrid) {
      addFloor(
        `floor-d${deployedCents}-u${minNetUsdCents}-b${minNetBps}`,
        deployedCents,
        minNetUsdCents,
        minNetBps,
      );
    }
  }
}

// ─── Gate grid ──────────────────────────────────────────────────────────────

const gateCombos: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 0],
  [0, 0, 100],
  [5_000, 0, 0],
  [5_000, 0, 100],
  [5_000, 100, 100],
  [50, 0, 100],
  [49, 0, 100],
  [100_000, 0, 100],
  [100_000, 200, 100],
  [12_345, 0, 100],
  [12_345, 0, 250],
  [100, 0, 5_000],
];
const netMagGrid = [0, 1, 49, 50, 51, 100, 499, 500, 501, 1_000] as const;

for (const known of [true, false]) {
  for (const netNeg of [false, true]) {
    for (const netMagCents of netMagGrid) {
      for (const [deployedCents, minNetUsdCents, minNetBps] of gateCombos) {
        addGate(
          `gate-k${known ? 1 : 0}-neg${netNeg ? 1 : 0}-net${netMagCents}-d${deployedCents}-u${minNetUsdCents}-b${minNetBps}`,
          known,
          netNeg,
          netMagCents,
          deployedCents,
          minNetUsdCents,
          minNetBps,
        );
      }
    }
  }
}

// ─── Seeded sweep ───────────────────────────────────────────────────────────

const rand = seeded(0x7a91);
for (let i = 0; i < 120; i += 1) {
  const deployedCents = Math.floor(rand() * 2_000_000);
  const minNetUsdCents = Math.floor(rand() * 2_000);
  const minNetBps = Math.floor(rand() * 5_001);
  addFloor(`seeded-floor-${i}`, deployedCents, minNetUsdCents, minNetBps);
  addGate(
    `seeded-gate-${i}`,
    rand() >= 0.15,
    rand() < 0.25,
    Math.floor(rand() * 20_000),
    deployedCents,
    minNetUsdCents,
    minNetBps,
  );
}

function floorSignature(r: TaFloorRow): string {
  const pctFloor = Math.floor((r.deployed_cents * r.min_net_bps + 5_000) / 10_000);
  return JSON.stringify([
    r.min_net_usd_cents > pctFloor,
    r.deployed_cents === 0,
    r.min_net_bps === 0,
    r.min_net_usd_cents === 0,
    r.expected_min_net_pct_cents,
    r.expected_effective_min_net_cents,
  ]);
}

function gateSignature(r: TaGateRow): string {
  const signedLoss = r.net_neg && r.net_mag_cents > 0;
  return JSON.stringify([
    r.known,
    signedLoss,
    r.net_mag_cents === 0,
    r.min_net_usd_cents <= r.net_mag_cents,
    r.deployed_cents * r.min_net_bps <= r.net_mag_cents * 10_000,
    r.expected_passes,
  ]);
}

function dedupeBySignature<T>(rows: readonly T[], signature: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = signature(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const floorRows = dedupeBySignature(floor, floorSignature);
const gateRows = dedupeBySignature(gate, gateSignature);

writeFileSync(
  FIXTURE_PATH,
  `${JSON.stringify({ floor: floorRows, gate: gateRows }, null, 2)}\n`,
  "utf8",
);
process.stderr.write(`ta-profit-floor fixture: ${floorRows.length + gateRows.length} rows\n`);
