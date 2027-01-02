// Generates the Blood parity fixture table for the auto-learning dev-blocklist
// kernels (`native/blood/dev_blocklist_kernels.blood`, family `dev-blocklist`).
//
// Oracle: the frozen kernel rule in `scripts/blood/oracle-dev-blocklist.ts`
// (Lean twins `dev_blocklist_*` in `native/lean/PrismFormal/Kernels.lean`).
// Inputs are boolean eligibility gates plus epoch-millisecond timestamps.
//
// Regenerate with: bun run scripts/blood/gen-dev-blocklist-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { devBlocklistKernelRow, type DevBlocklistKernelCase } from "./oracle-dev-blocklist.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/dev-blocklist-cases.json",
);

type CaseSpec = DevBlocklistKernelCase;

const BASE: CaseSpec = {
  name: "",
  enabled: true,
  confirmed_rug: true,
  deployer_known: true,
  manually_allowlisted: false,
  is_major_or_system: false,
  now_ms: 1_700_000_000_000,
  ttl_ms: 604_800_000,
  existing_expires_at_ms: 0,
};

const caseOf = (name: string, patch: Partial<CaseSpec>): CaseSpec => ({
  ...BASE,
  name,
  ...patch,
});

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function leanPinCases(): CaseSpec[] {
  return [
    caseOf("lean-quarantine", {}),
    caseOf("lean-disabled", { enabled: false }),
    caseOf("lean-unconfirmed", { confirmed_rug: false }),
    caseOf("lean-unknown-deployer", { deployer_known: false }),
    caseOf("lean-manually-allowlisted", { manually_allowlisted: true }),
    caseOf("lean-major-or-system", { is_major_or_system: true }),
    caseOf("lean-expiry-extends", {
      now_ms: 1_000_000,
      ttl_ms: 604_800_000,
      existing_expires_at_ms: 0,
    }),
    caseOf("lean-expiry-keeps-longer", {
      now_ms: 1_000_000,
      ttl_ms: 604_800_000,
      existing_expires_at_ms: 900_000_000,
    }),
  ];
}

function gateCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const gates: ReadonlyArray<readonly [string, Partial<CaseSpec>]> = [
    ["enabled-off", { enabled: false }],
    ["confirmed-off", { confirmed_rug: false }],
    ["deployer-unknown", { deployer_known: false }],
    ["allowlisted", { manually_allowlisted: true }],
    ["major-system", { is_major_or_system: true }],
    ["all-on", {}],
  ];
  for (const [label, patch] of gates) {
    out.push(caseOf(`gate-${label}`, patch));
    // A disabled gate must still preserve an existing expiry byte-identically.
    out.push(
      caseOf(`gate-${label}-existing`, {
        ...patch,
        existing_expires_at_ms: 2_000_000_000_000,
      }),
    );
  }
  return out;
}

function ttlCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const now = 1_700_000_000_000;
  const ttls = [0, 1, 3_600_000, 604_800_000, 2_592_000_000];
  for (const ttl of ttls) {
    for (const existing of [0, now - 1, now, now + 1, now + 604_800_000]) {
      if (existing < 0) continue;
      out.push(
        caseOf(`ttl-${ttl}-existing-${existing}`, {
          now_ms: now,
          ttl_ms: ttl,
          existing_expires_at_ms: existing,
        }),
      );
    }
  }
  return out;
}

function seededCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const rand = seeded(0xdeed_b10c);
  for (let i = 0; i < 120; i += 1) {
    out.push(
      caseOf(`seeded-${i}`, {
        enabled: rand() < 0.85,
        confirmed_rug: rand() < 0.8,
        deployer_known: rand() < 0.8,
        manually_allowlisted: rand() < 0.2,
        is_major_or_system: rand() < 0.1,
        now_ms: Math.floor(rand() * 2_000_000_000_000),
        ttl_ms: Math.floor(rand() * 2_592_000_000),
        existing_expires_at_ms: Math.floor(rand() * 2_000_000_000_000),
      }),
    );
  }
  return out;
}

function cases(): CaseSpec[] {
  return [...leanPinCases(), ...gateCases(), ...ttlCases(), ...seededCases()];
}

export function buildFixture() {
  return cases().map((c) => {
    const row = devBlocklistKernelRow(c);
    return {
      name: c.name,
      enabled: c.enabled,
      confirmed_rug: c.confirmed_rug,
      deployer_known: c.deployer_known,
      manually_allowlisted: c.manually_allowlisted,
      is_major_or_system: c.is_major_or_system,
      now_ms: c.now_ms,
      ttl_ms: c.ttl_ms,
      existing_expires_at_ms: c.existing_expires_at_ms,
      expected_quarantine: row.quarantine,
      expected_new_expires_at_ms: row.newExpiresAtMs,
    };
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
